import { runtimeState } from './state.js';
import { getSettings } from './settings.js';
import { eventSource, event_types, getContext, isGenerating, isTTSPlaybackActive } from './sillytavern.js';
import { autoContinue, sameChat } from './controller.js';
import { stopListening } from './audio.js';
import { forceHandsFreeOff, renderHandsFreeControls, setHandsFreeEnabled } from './ui.js';
import { reportSetupError } from './validation.js';
import { isEmptyReply } from './empty-reply.js';

// ST emits TTS_AUDIO_READY once per item added to its FIFO audio queue.
// Mirror only message IDs, never audio or text. Track them even while the mode
// is off so enabling halfway through a multi-part message works.
const queuedIds = [];
let playingId;
let synthesizingId;
let awaitingId;

function resetPlayback() {
    queuedIds.length = 0;
    playingId = synthesizingId = awaitingId = undefined;
    if (runtimeState.storywriter) void forceHandsFreeOff('story playback reset');
}

export function trackNarration(audio) {
    if (!event_types.TTS_AUDIO_READY) return;

    if (event_types.TTS_JOB_STARTED) {
        eventSource.on(event_types.TTS_JOB_STARTED, ({ messageId }) => { synthesizingId = messageId; });
    }
    if (event_types.TTS_JOB_COMPLETE) {
        eventSource.on(event_types.TTS_JOB_COMPLETE, () => { synthesizingId = undefined; });
    }
    eventSource.on(event_types.TTS_AUDIO_READY, ({ messageId }) => {
        queuedIds.push(messageId ?? null);
    });
    audio.addEventListener('playing', () => {
        // A resume or buffering event is still the same queue item.
        if (playingId !== undefined || audio.src?.endsWith('/sounds/silence.mp3')) return;
        playingId = queuedIds.shift() ?? null;
        if (!Number.isInteger(playingId)) return;
        if (playingId === awaitingId) {
            const context = getContext();
            if (isEmptyReply(context.chat[playingId], context)) return;
        }
        if (awaitingId !== undefined && playingId >= awaitingId) awaitingId = undefined;
        const story = runtimeState.storywriter;
        if (!story) return;
        story.heard = playingId;
        advanceStory();
    });
    audio.addEventListener('ended', () => { playingId = undefined; });
    audio.addEventListener('emptied', () => {
        if (!audio.getAttribute('src')) resetPlayback();
    });
    audio.addEventListener('error', resetPlayback);

    for (const event of [event_types.CHAT_CHANGED, event_types.MESSAGE_DELETED, event_types.MESSAGE_SWIPED]) {
        if (event) eventSource.on(event, resetPlayback);
    }
    for (const event of [event_types.MESSAGE_SENT, event_types.GENERATION_STOPPED]) {
        if (event) eventSource.on(event, () => {
            if (runtimeState.storywriter) void forceHandsFreeOff('manual interruption');
        });
    }
    // A streamed paragraph may already be audible during text generation.
    for (const event of [event_types.GENERATION_ENDED, event_types.GROUP_WRAPPER_FINISHED]) {
        if (event) eventSource.on(event, () => {
            if (runtimeState.storywriter) setTimeout(advanceStory, 0);
        });
    }
}

function canNarrate(context) {
    const tts = context.extensionSettings.tts;
    return tts?.enabled && tts.auto_generation && event_types.TTS_AUDIO_READY
        && document.getElementById('tts_audio');
}

export async function setStorywriterEnabled(enabled) {
    const active = runtimeState.storywriter;
    if (!enabled) {
        if (!active) return;
        const resume = active.resumeVoice;
        await forceHandsFreeOff('story finished');
        if (resume && sameChat(active.context, getContext())) await setHandsFreeEnabled(true);
        return;
    }
    if (active) return;

    const context = getContext();
    if (!canNarrate(context) || !context.chat?.length) {
        reportSetupError('Storywriter needs an open chat and SillyTavern TTS with Auto Generation and audio events enabled.');
        renderHandsFreeControls();
        return;
    }

    // When idle, start one Cook immediately. If narration or generation is
    // pending, wait for the corresponding message to actually reach playback.
    const idle = playingId === undefined && !isTTSPlaybackActive() && !queuedIds.length
        && synthesizingId === undefined && !isGenerating() && !runtimeState.isCooking;
    const story = {
        controller: new AbortController(),
        context,
        resumeVoice: getSettings().enabled,
        heard: idle ? context.chat.length - 1 : playingId,
        requestedFor: -1
    };
    runtimeState.storywriter = story;
    getSettings().enabled = true;
    await stopListening();
    if (runtimeState.storywriter === story) advanceStory();
}

// One new request per audible message, even if it has many paragraphs, voices
// or streaming chunks. Text completion and audio readiness never grant credit.
function advanceStory() {
    const story = runtimeState.storywriter;
    if (!story || runtimeState.isCooking || isGenerating() || awaitingId !== undefined) return;
    const context = getContext();
    if (!sameChat(story.context, context) || !canNarrate(context)) {
        void forceHandsFreeOff('story context changed');
        return;
    }
    const last = context.chat.length - 1;
    if (story.heard !== last || last <= story.requestedFor) return;

    story.requestedFor = last;
    awaitingId = last + 1;
    void autoContinue(story).finally(() => {
        // A rejected request or protected draft can end the session before
        // this callback. Do not keep waiting for a message that was never made.
        const current = getContext();
        if (sameChat(story.context, current) && awaitingId === last + 1
            && !isGenerating() && (current.chat.length <= last + 1 || isEmptyReply(current.chat[last + 1], current))) {
            awaitingId = undefined;
            if (runtimeState.storywriter === story) {
                reportSetupError('Storywriter stopped because no new message was generated.');
                void forceHandsFreeOff('no new story message');
            }
            return;
        }
        // The next message may have begun playing while Generate was finishing.
        if (runtimeState.storywriter === story) advanceStory();
    });
}
