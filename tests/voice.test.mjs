// Run with Node 22.15+ using node --test tests/voice.test.mjs.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, test } from 'node:test';

// Stub only the host's script.js import. Use the extension's real control flow.
registerHooks({
    resolve(name, context, next) {
        if (name !== '../../../../script.js') return next(name, context);
        const source = `
            export const eventSource = {}, event_types = {};
            export const sendMessageAsUser = text => globalThis.sent.push(text);
        `;
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    }
});

const { initializeSettings, selectProvider, setCustomEndpoint } = await import('../settings.js');
const { runtimeState } = await import('../state.js');
const { onTTSPlaybackEnded } = await import('../controller.js');
const { setHandsFreeEnabled, forceHandsFreeOff } = await import('../ui.js');
const { hookAudioElement } = await import('../tts.js');

let chat, settings, frame, stream, audio, request, generations;

beforeEach(() => {
    chat = { chatId: 'original', characterId: 1, extensionSettings: {}, saveSettingsDebounced() {} };
    generations = [];
    globalThis.sent = [];
    globalThis.SillyTavern = {
        getContext: () => ({ ...chat, generate: (...args) => generations.push(args) })
    };
    globalThis.$ = () => ({ length: 0, prop() {} });
    audio = new EventTarget();
    audio.paused = true;
    globalThis.document = { getElementById: id => id === 'tts_audio' ? audio : null };
    globalThis.requestAnimationFrame = fn => { frame = fn; return 1; };
    globalThis.cancelAnimationFrame = () => { frame = null; };

    const track = { stopped: false, stop() { this.stopped = true; } };
    stream = { getTracks: () => [track] };
    navigator.mediaDevices = { getUserMedia: async () => stream };
    globalThis.window = {
        AudioContext: class {
            createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
            createAnalyser() { return { frequencyBinCount: 1, getByteFrequencyData: bins => bins.fill(100) }; }
            close() {}
        }
    };
    globalThis.MediaRecorder = class {
        start() { this.state = 'recording'; }
        stop() { this.state = 'inactive'; }
    };
    request = null;
    globalThis.fetch = async (url, options) => {
        request = { url, ...options };
        return { ok: true, json: async () => ({ text: 'Hallo' }) };
    };
    settings = initializeSettings(chat);
    settings.api_key = 'test-key';
    hookAudioElement();
});

afterEach(async () => {
    await forceHandsFreeOff();
    assert.equal(runtimeState.capture, null);
});

async function record() {
    await setHandsFreeEnabled(true);
    frame();
    const recorder = runtimeState.recorder;
    recorder.ondataavailable({ data: new Blob(['sample'], { type: 'audio/mp4;codecs=mp4a.40.2' }) });
    recorder.stop();
    return recorder;
}

test('custom endpoints cannot inherit another provider or server key', async () => {
    settings.model = 'chosen-model';
    selectProvider('local');
    setCustomEndpoint('http://localhost:8500/v1');
    await (await record()).onstop();
    assert.equal(request.headers.Authorization, undefined);
    assert.equal(request.body.get('file').name, 'recording.m4a');
    assert.equal(request.body.has('language'), false);
    settings.api_key = 'custom-key';
    setCustomEndpoint('http://localhost:9000/v1');
    assert.equal(settings.api_key, '');
    selectProvider('openrouter');
    assert.equal(settings.api_key, 'test-key');
    assert.equal(settings.model, 'chosen-model');
});

test('one spoken reply uses the actual format and fixed language', async () => {
    settings.transcription_language = 'de';
    await (await record()).onstop();
    const body = JSON.parse(request.body);
    assert.equal(body.language, 'de');
    assert.equal(body.input_audio.format, 'm4a');
    assert.deepEqual(sent, ['Hallo']);
    assert.deepEqual(generations, [['normal', { automatic_trigger: true }]]);
});

test('a late permission grant cannot reopen a disabled mic', async () => {
    const permission = Promise.withResolvers();
    navigator.mediaDevices.getUserMedia = () => permission.promise;
    settings.enabled = true;
    const pending = onTTSPlaybackEnded();
    await forceHandsFreeOff();
    permission.resolve(stream);
    await pending;
    assert.equal(stream.getTracks()[0].stopped, true);
    assert.equal(runtimeState.isListening, false);
});

test('a later TTS chunk cancels even a queued recorder stop event', async () => {
    const recorder = await record();
    const queuedStop = recorder.onstop;
    audio.dispatchEvent(new Event('play'));
    await queuedStop();
    assert.equal(request, null);
    assert.equal(stream.getTracks()[0].stopped, true);
});

test('a late transcript cannot enter another chat or stop its microphone', async () => {
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    globalThis.fetch = (url, options) => {
        started.resolve(options.signal);
        return response.promise;
    };
    const pending = (await record()).onstop();
    const signal = await started.promise;
    chat.chatId = 'other';
    await forceHandsFreeOff();
    await setHandsFreeEnabled(true);
    assert.equal(signal.aborted, true);
    response.resolve({ ok: true, json: async () => ({ text: 'late' }) });
    await pending;
    assert.deepEqual(sent, []);
    assert.deepEqual(generations, []);
    assert.equal(runtimeState.isListening, true);
});
