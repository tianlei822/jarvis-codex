import AppKit
import AVFoundation
import Foundation
import Speech

private final class AudioFrameGate {
    private let lock = NSLock()
    private var opened = false

    func openOnce() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !opened else { return false }
        opened = true
        return true
    }
}

final class WakeListener {
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    private var audioEngine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var hasWoken = false
    private var recognitionGeneration = 0
    private var readyGeneration = 0
    private var restartWorkItem: DispatchWorkItem?
    private var healthCheckWorkItem: DispatchWorkItem?
    private var configurationObserver: NSObjectProtocol?
    private let eventFile: URL?
    private let hostApp: URL?
    private let recognitionRestartDelay: TimeInterval = 0.35
    private let recognitionHealthCheckInterval: TimeInterval = 10

    private let phrases = [
        "嗨jarvis",
        "嘿jarvis",
        "hijarvis",
        "heyjarvis",
        "嗨贾维斯",
        "嘿贾维斯",
    ]
    private let contextualPhrases = [
        "嗨 Jarvis",
        "嘿 Jarvis",
        "Hi Jarvis",
        "Hey Jarvis",
        "嗨贾维斯",
        "嘿贾维斯",
    ]

    init() {
        if
            let index = CommandLine.arguments.firstIndex(of: "--event-file"),
            CommandLine.arguments.indices.contains(index + 1)
        {
            eventFile = URL(fileURLWithPath: CommandLine.arguments[index + 1])
        } else {
            eventFile = nil
        }
        if
            let index = CommandLine.arguments.firstIndex(of: "--host-app"),
            CommandLine.arguments.indices.contains(index + 1)
        {
            hostApp = URL(fileURLWithPath: CommandLine.arguments[index + 1])
        } else {
            hostApp = nil
        }
        observeAudioEngineConfiguration()
    }

    private func observeAudioEngineConfiguration() {
        configurationObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: audioEngine,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.task != nil else { return }
            self.scheduleRecognitionRestart()
        }
    }

    private func replaceAudioEngine() {
        if let configurationObserver {
            NotificationCenter.default.removeObserver(configurationObserver)
            self.configurationObserver = nil
        }
        audioEngine = AVAudioEngine()
        observeAudioEngineConfiguration()
    }

    deinit {
        if let configurationObserver {
            NotificationCenter.default.removeObserver(configurationObserver)
        }
    }

    func run() {
        emit(["type": "boot"])
        if CommandLine.arguments.contains("--test-wake") {
            emit(["type": "wake", "phrase": "automated cold-launch test"])
            openHostApp()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.75) {
                exit(0)
            }
            RunLoop.main.run()
            return
        }

        guard let recognizer, recognizer.isAvailable else {
            emit(["type": "error", "message": "speech recognizer unavailable"])
            exit(2)
        }

        let currentAuthorization = SFSpeechRecognizer.authorizationStatus()
        emit([
            "type": "authorization",
            "status": authorizationName(currentAuthorization),
        ])
        if currentAuthorization == .authorized {
            startRecognition()
            RunLoop.main.run()
            return
        }

        SFSpeechRecognizer.requestAuthorization { [weak self] status in
            DispatchQueue.main.async {
                guard let self else { return }
                guard status == .authorized else {
                    self.emit([
                        "type": "authorization",
                        "status": self.authorizationName(status),
                    ])
                    exit(3)
                }
                self.emit(["type": "authorization", "status": "authorized"])
                self.startRecognition()
            }
        }

        RunLoop.main.run()
    }

    private func startRecognition() {
        restartWorkItem?.cancel()
        restartWorkItem = nil
        healthCheckWorkItem?.cancel()
        healthCheckWorkItem = nil
        replaceAudioEngine()
        recognitionGeneration += 1
        let generation = recognitionGeneration
        let input = audioEngine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            emit(["type": "error", "message": "microphone input unavailable"])
            exit(4)
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.contextualStrings = contextualPhrases
        guard recognizer?.supportsOnDeviceRecognition == true else {
            emit(["type": "error", "message": "on-device speech recognition unavailable"])
            exit(7)
        }
        request.requiresOnDeviceRecognition = true
        if #available(macOS 13.0, *) {
            request.addsPunctuation = false
        }
        self.request = request

        input.removeTap(onBus: 0)
        let audioFrameGate = AudioFrameGate()
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            request.append(buffer)
            guard buffer.frameLength > 0, audioFrameGate.openOnce() else { return }
            DispatchQueue.main.async {
                self?.markAudioReady(for: generation)
            }
        }

        do {
            audioEngine.prepare()
            try audioEngine.start()
        } catch {
            emit(["type": "error", "message": "microphone start failed"])
            exit(5)
        }

        task = recognizer?.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                guard
                    let self,
                    !self.hasWoken,
                    generation == self.recognitionGeneration
                else { return }
                if let result {
                    let spoken = self.normalize(result.bestTranscription.formattedString)
                    if self.phrases.contains(where: spoken.contains) {
                        self.hasWoken = true
                        self.emit([
                            "type": "wake",
                            "phrase": result.bestTranscription.formattedString,
                        ])
                        self.stop()
                        self.openHostApp()
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.75) {
                            exit(0)
                        }
                        return
                    }
                    if result.isFinal {
                        self.scheduleRecognitionRestart()
                        return
                    }
                }
                if error != nil {
                    self.scheduleRecognitionRestart()
                }
            }
        }
        scheduleRecognitionHealthCheck(for: generation)
    }

    private func markAudioReady(for generation: Int) {
        guard
            !hasWoken,
            generation == recognitionGeneration,
            audioEngine.isRunning,
            task != nil
        else { return }
        if readyGeneration == generation { return }
        readyGeneration = generation
        emit(["type": "ready"])
    }

    private func scheduleRecognitionHealthCheck(for generation: Int) {
        healthCheckWorkItem?.cancel()
        let healthCheck = DispatchWorkItem { [weak self] in
            guard
                let self,
                !self.hasWoken,
                generation == self.recognitionGeneration
            else { return }
            guard
                self.readyGeneration == generation,
                self.audioEngine.isRunning,
                let task = self.task
            else {
                self.scheduleRecognitionRestart()
                return
            }
            switch task.state {
            case .starting, .running:
                self.scheduleRecognitionHealthCheck(for: generation)
            case .finishing, .canceling, .completed:
                self.scheduleRecognitionRestart()
            @unknown default:
                self.scheduleRecognitionRestart()
            }
        }
        healthCheckWorkItem = healthCheck
        DispatchQueue.main.asyncAfter(
            deadline: .now() + recognitionHealthCheckInterval,
            execute: healthCheck
        )
    }

    private func scheduleRecognitionRestart() {
        guard !hasWoken, restartWorkItem == nil else { return }
        emit(["type": "restarting"])
        let restart = DispatchWorkItem { [weak self] in
            guard let self, !self.hasWoken else { return }
            self.restartWorkItem = nil
            self.startRecognition()
        }
        restartWorkItem = restart
        stopRecognitionSession()
        DispatchQueue.main.asyncAfter(
            deadline: .now() + recognitionRestartDelay,
            execute: restart
        )
    }

    private func stopRecognitionSession() {
        recognitionGeneration += 1
        healthCheckWorkItem?.cancel()
        healthCheckWorkItem = nil
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        audioEngine.inputNode.removeTap(onBus: 0)
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
    }

    private func stop() {
        restartWorkItem?.cancel()
        restartWorkItem = nil
        stopRecognitionSession()
    }

    private func openHostApp() {
        guard let hostApp else { return }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        configuration.arguments = ["--jarvis-wake"]
        NSWorkspace.shared.openApplication(
            at: hostApp,
            configuration: configuration
        ) { [weak self] _, error in
            if let error {
                self?.emit([
                    "type": "error",
                    "message": "could not open Jarvis: \(error.localizedDescription)",
                ])
            }
        }
    }

    private func normalize(_ value: String) -> String {
        value
            .lowercased()
            .replacingOccurrences(of: " ", with: "")
            .replacingOccurrences(of: ",", with: "")
            .replacingOccurrences(of: "，", with: "")
            .replacingOccurrences(of: ".", with: "")
            .replacingOccurrences(of: "。", with: "")
            .replacingOccurrences(of: "！", with: "")
            .replacingOccurrences(of: "!", with: "")
    }

    private func authorizationName(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
        switch status {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown"
        }
    }

    private func emit(_ value: [String: String]) {
        guard
            let data = try? JSONSerialization.data(withJSONObject: value),
            let line = String(data: data, encoding: .utf8)
        else { return }
        if let eventFile {
            let data = Data((line + "\n").utf8)
            if let handle = try? FileHandle(forWritingTo: eventFile) {
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
                try? handle.close()
            } else {
                try? data.write(to: eventFile, options: .atomic)
            }
        } else {
            print(line)
            fflush(stdout)
        }
    }
}

let listener = WakeListener()
listener.run()
