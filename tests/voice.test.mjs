// Run with Node 22.15+ using node --test tests/voice.test.mjs.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { setImmediate as tick } from 'node:timers/promises';
import { afterEach, beforeEach, test } from 'node:test';

// Stub only the host's script.js import. Use the extension's real control flow.
registerHooks({
    resolve(name, context, next) {
        if (name !== '../../../../script.js') return next(name, context);
        const source = `
            import { EventEmitter } from 'node:events';
            export const eventSource = new EventEmitter();
            export const event_types = new Proxy({}, { get: (_, name) => name });
            export const isGenerating = () => globalThis.generating;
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

const { eventSource } = await import('../sillytavern.js');
const { setStorywriterEnabled: story } = await import('../storywriter.js');

let chat, settings, frame, stream, audio, request, generations;

beforeEach(() => {
    chat = { mainApi: 'openai', chatId: 'original', characterId: 1, extensionSettings: {}, saveSettingsDebounced() {} };
    chat.chat = [{ mes: 'A' }];
    chat.extensionSettings.tts = { enabled: true, auto_generation: true };
    globalThis.generating = false;
    generations = [];
    globalThis.sent = [];
    globalThis.SillyTavern = {
        getContext: () => ({ generate: (...args) => generations.push(args), ...chat })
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
    eventSource.emit('CHAT_CHANGED');
    eventSource.removeAllListeners();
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

function queueAudio(messageId) {
    eventSource.emit('TTS_AUDIO_READY', { messageId });
}

function play() {
    audio.paused = false;
    audio.dispatchEvent(new Event('play'));
    audio.dispatchEvent(new Event('playing'));
}

function end() {
    audio.paused = true;
    audio.dispatchEvent(new Event('ended'));
}

function writeNext(type, options) {
    generations.push({ type, options });
    chat.chat.push({ mes: 'Next' });
}

test('Storywriter stays one message ahead across chunks, buffering and long gaps', async () => {
    settings.api_key = '';
    settings.cook_nudge_role = 'double';
    const prompt = { type: 'normal', messages: [{ role: 'assistant', content: 'A' }] };
    chat.generate = (...args) => {
        eventSource.emit('CHAT_COMPLETION_SETTINGS_READY', prompt);
        writeNext(...args);
    };
    queueAudio(0);
    play();
    await story(true);
    await tick();
    assert.equal(generations.length, 1);
    assert.deepEqual(prompt.messages.slice(1), [
        { role: 'system', content: settings.cook_nudge_text }, { role: 'user', content: '' }
    ]);
    queueAudio(0); // A's second paragraph
    queueAudio(1); // B already synthesized
    play(); // A resumes from buffering
    end();
    play();
    end();
    await tick();
    assert.equal(generations.length, 1);
    assert.equal(runtimeState.ttsEndTimer, null);
    assert.equal(runtimeState.mediaStream, null);
    play(); // B finally starts
    await tick();
    assert.equal(generations.length, 2);
    await story(false);
    queueAudio(2);
    end();
    play();
    assert.equal(generations.length, 2);
    assert.equal(settings.enabled, false);
});

test('idle Storywriter starts once and rapid toggles cannot bypass the pending reply', async () => {
    chat.generate = writeNext;
    await story(true);
    await tick();
    await story(false);
    await story(true);
    await tick();
    assert.equal(generations.length, 1);
    queueAudio(1);
    play();
    await tick();
    assert.equal(generations.length, 2);
});

test('played streaming chunks wait for text completion before starting the next Cook', async () => {
    const done = Promise.withResolvers();
    chat.generate = (...args) => {
        writeNext(...args);
        return done.promise;
    };
    await story(true);
    queueAudio(1);
    play();
    assert.equal(generations.length, 1);
    done.resolve();
    await tick();
    assert.equal(generations.length, 2);
    assert.equal(eventSource.listenerCount('CHAT_COMPLETION_SETTINGS_READY'), 0);
});

test('an already queued first message has to start before Storywriter advances', async () => {
    chat.generate = writeNext;
    queueAudio(0);
    await story(true);
    assert.equal(generations.length, 0);
    play();
    await tick();
    assert.equal(generations.length, 1);
    eventSource.emit('CHAT_CHANGED');
    end();
    queueAudio(1);
    play();
    assert.equal(generations.length, 1);
    assert.equal(runtimeState.storywriter, null);
});

test('switching from hands-free pauses the mic and keeps the normal timings', async () => {
    await setHandsFreeEnabled(true);
    settings.delay = 17;
    settings.speech_pause = 2;
    chat.generate = writeNext;
    await story(true);
    await tick();
    assert.equal(stream.getTracks()[0].stopped, true);
    assert.equal(runtimeState.silenceTimer, null);
    assert.equal(runtimeState.isListening, false);
    queueAudio(1);
    play();
    await tick();
    await story(false);
    assert.equal(settings.enabled, true);
    assert.equal(settings.delay, 17);
    assert.equal(settings.speech_pause, 2);
    assert.equal(runtimeState.isListening, false);
});

test('group narration requests only the current speaker', async () => {
    chat.groupId = 'team';
    chat.chat[0].original_avatar = 'b';
    chat.groups = [{ id: 'team', members: ['a', 'b'] }];
    chat.characters = [{ avatar: 'a' }, { avatar: 'b' }];
    chat.generate = writeNext;
    await story(true);
    await tick();
    assert.equal(generations[0].options.force_chid, 1);
});

test('a failed generation cannot block the next explicit start', async () => {
    chat.generate = async () => { throw new Error('test failure'); };
    await story(true);
    await tick();
    assert.equal(runtimeState.storywriter, null);
    chat.generate = writeNext;
    await story(true);
    await tick();
    assert.equal(generations.length, 1);
});

test('manual interruption never schedules a second reply in the background', async () => {
    const done = Promise.withResolvers();
    chat.generate = (...args) => {
        writeNext(...args);
        return done.promise;
    };
    await story(true);
    eventSource.emit('MESSAGE_SENT', 2);
    queueAudio(1);
    play();
    done.resolve();
    await tick();
    assert.equal(generations.length, 1);
    assert.equal(runtimeState.storywriter, null);
    assert.equal(eventSource.listenerCount('CHAT_COMPLETION_SETTINGS_READY'), 0);
});

test('Storywriter waits for the current model stream and ignores duplicate events', async () => {
    globalThis.generating = true;
    chat.generate = writeNext;
    queueAudio(0);
    play();
    await story(true);
    assert.equal(generations.length, 0);
    globalThis.generating = false;
    eventSource.emit('GENERATION_ENDED');
    eventSource.emit('GENERATION_ENDED');
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(generations.length, 1);
});

test('100 turns of multi-segment narration keep exactly one unread reply', async () => {
    chat.generate = writeNext;
    await story(true);
    await tick();
    for (let id = 1; id <= 100; id++) {
        const parts = 1 + id % 4;
        for (let i = 0; i < parts; i++) queueAudio(id);
        assert.equal(generations.length, id);
        for (let i = 0; i < parts; i++) {
            play();
            play();
            await tick();
            assert.equal(generations.length, id + 1);
            end();
        }
    }
    assert.equal(runtimeState.silenceTimer, null);
    assert.equal(runtimeState.ttsEndTimer, null);
});
