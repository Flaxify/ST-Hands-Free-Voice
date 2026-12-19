import { defaultSettings, VOLUME_THRESHOLD } from './constants.js';
import { runtimeState } from './state.js';
import { getSettings } from './settings.js';
import { forceHandsFreeOff, renderHandsFreeControls } from './ui.js';
import { reportMicrophonePermissionError, reportSetupError, validateSetupBeforeListening } from './validation.js';

function getVolumeThreshold() {
    return Number(getSettings().volume_threshold) || VOLUME_THRESHOLD;
}

export function getCurrentVolume() {
    if (!runtimeState.analyserNode) return 0;
    const data = new Uint8Array(runtimeState.analyserNode.frequencyBinCount);
    runtimeState.analyserNode.getByteFrequencyData(data);
    return data.reduce((a, b) => a + b, 0) / data.length;
}

export async function startVoiceDetection(signal, onRecording) {
    if (!validateSetupBeforeListening()) {
        await forceHandsFreeOff('invalid setup');
        return;
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        // Permission prompts can outlive the chat or a quick off/on toggle.
        if (signal.aborted) {
            stream.getTracks().forEach(track => track.stop());
            return;
        }
        runtimeState.mediaStream = stream;
        const context = new (window.AudioContext || window.webkitAudioContext)();
        runtimeState.audioContext = context;
        if (context.state === 'suspended') {
            await context.resume();
            if (signal.aborted) return;
        }

        runtimeState.sourceNode = context.createMediaStreamSource(stream);
        runtimeState.analyserNode = context.createAnalyser();
        runtimeState.analyserNode.fftSize = 512;
        runtimeState.sourceNode.connect(runtimeState.analyserNode);

        runtimeState.isListening = true;
        renderHandsFreeControls();

        const checkLevel = () => {
            if (signal.aborted || !runtimeState.isListening) return;
            runtimeState.voiceDetectionFrame = null;
            const volume = getCurrentVolume();
            const threshold = getVolumeThreshold();
            if (volume > threshold) {
                clearSilenceTimer();
                try {
                    startRecording(signal, onRecording);
                } catch (err) {
                    handleRecorderError(err);
                }
                return;
            }
            runtimeState.voiceDetectionFrame = requestAnimationFrame(checkLevel);
        };
        runtimeState.voiceDetectionFrame = requestAnimationFrame(checkLevel);
    } catch (err) {
        if (signal.aborted) return;
        console.error("❌ Mic access failed:", err);
        if (isMicrophonePermissionError(err)) {
            reportMicrophonePermissionError();
        } else {
            reportSetupError('Unable to start the microphone. Check your input device and browser settings.');
        }
        await forceHandsFreeOff('microphone unavailable');
    }
}

function isMicrophonePermissionError(err) {
    return err?.name === 'NotAllowedError'
        || err?.name === 'PermissionDeniedError'
        || err?.name === 'SecurityError';
}

function handleRecorderError(err) {
    console.error('[Hands-Free Voice] Recording failed', err);
    reportSetupError('Audio recording failed. Check your microphone and browser support.');
    void forceHandsFreeOff('recording failed');
}

function startRecording(signal, onRecording) {
    const recorder = new MediaRecorder(runtimeState.mediaStream);
    runtimeState.recorder = recorder;
    const chunks = [];

    recorder.ondataavailable = e => {
        if (e.data.size) chunks.push(e.data);
    };
    recorder.onerror = event => {
        if (!signal.aborted) handleRecorderError(event.error);
    };
    recorder.onstop = async () => {
        if (signal.aborted || recorder !== runtimeState.recorder) return;
        runtimeState.isListening = false;
        const type = chunks[0]?.type || recorder.mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type });
        runtimeState.recorder = null;
        clearVolumePoller();
        await releaseAudioResources();
        if (!signal.aborted) await onRecording(blob);
    };

    recorder.start();
    renderHandsFreeControls();

    const settings = getSettings();
    const speechPauseMs = (settings.speech_pause || defaultSettings.speech_pause) * 1000;
    const maxRecordingMs = (settings.max_recording || defaultSettings.max_recording) * 1000;
    const pollIntervalMs = 100;

    let silentFor = 0;
    const startTime = Date.now();

    // Poll for in-speech silence and max-length cutoff
    clearVolumePoller();
    runtimeState.volumePoller = setInterval(() => {
        if (signal.aborted || recorder !== runtimeState.recorder) return;
        if (recorder.state !== "recording") {
            clearVolumePoller();
            return;
        }

        // Safety cap: max recording length
        if (Date.now() - startTime >= maxRecordingMs) {
            console.log(`⏱️ Max recording length (${getSettings().max_recording}s) reached – stopping`);
            clearVolumePoller();
            recorder.stop();
            return;
        }

        // Check for post-speech silence
        const volume = getCurrentVolume();
        if (volume <= getVolumeThreshold()) {
            silentFor += pollIntervalMs;
            if (silentFor >= speechPauseMs) {
                console.log(`🤫 Speech pause (${getSettings().speech_pause}s) reached – stopping recording`);
                clearVolumePoller();
                recorder.stop();
            }
        } else {
            silentFor = 0; // reset on any sound
        }
    }, pollIntervalMs);
}

function clearSilenceTimer() {
    if (!runtimeState.silenceTimer) return;
    clearTimeout(runtimeState.silenceTimer);
    runtimeState.silenceTimer = null;
}

function clearVolumePoller() {
    if (!runtimeState.volumePoller) return;
    clearInterval(runtimeState.volumePoller);
    runtimeState.volumePoller = null;
}

function cancelVoiceDetectionFrame() {
    if (!runtimeState.voiceDetectionFrame) return;
    cancelAnimationFrame(runtimeState.voiceDetectionFrame);
    runtimeState.voiceDetectionFrame = null;
}

async function releaseAudioResources() {
    // Drop shared references before awaiting close(). A new turn can start meanwhile.
    const { sourceNode, mediaStream, audioContext } = runtimeState;
    runtimeState.mediaStream = null;
    runtimeState.sourceNode = null;
    runtimeState.audioContext = null;
    runtimeState.analyserNode = null;

    try {
        sourceNode?.disconnect();
    } catch {
        // The node may already be disconnected during browser teardown.
    }
    mediaStream?.getTracks().forEach(track => track.stop());
    renderHandsFreeControls();

    if (audioContext && audioContext.state !== 'closed') {
        try {
            await audioContext.close();
        } catch (err) {
            console.warn("⚠️ AudioContext close failed:", err);
        }
    }
}

export function stopMicrophone() {
    runtimeState.isListening = false;
    clearSilenceTimer();
    clearVolumePoller();
    cancelVoiceDetectionFrame();

    const recorder = runtimeState.recorder;
    runtimeState.recorder = null;
    if (recorder) {
        // stop() marks the recorder inactive before the final events are delivered.
        recorder.onstop = recorder.ondataavailable = recorder.onerror = null;
        if (recorder.state !== 'inactive') {
            try {
                recorder.stop();
            } catch (err) {
                console.warn("⚠️ Recorder stop failed:", err);
            }
        }
    }
    return releaseAudioResources();
}

export function stopListening() {
    runtimeState.capture?.abort();
    runtimeState.capture = null;
    runtimeState.isTranscribing = false;
    clearTimeout(runtimeState.ttsEndTimer);
    runtimeState.ttsEndTimer = null;
    return stopMicrophone();
}
