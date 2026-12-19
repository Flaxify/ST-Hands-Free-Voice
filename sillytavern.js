import * as host from '../../../../script.js';

const { eventSource, event_types, sendMessageAsUser } = host;

export { eventSource, event_types, sendMessageAsUser };

export function getContext() {
    return SillyTavern.getContext();
}

export function isTTSPlaybackActive() {
    const audio = document.getElementById('tts_audio');
    return !!(audio && !audio.paused && !audio.ended);
}

export function isGenerating() {
    return host.isGenerating?.() ?? !!host.is_send_press;
}

// The UI swipe emits MESSAGE_SWIPED, which flushes ST's entire TTS queue,
// including the previous story message that may still be playing. Use the same
// swipe generation path with a fresh slot, leaving current playback alone.
export async function generateSwipe(context, message, options) {
    host.ensureSwipes?.(message);
    host.syncMesToSwipe?.(context.chat.length - 1);
    if (!message.swipes?.length || !Number.isInteger(message.swipe_id)) {
        throw new Error('Missing swipe history');
    }

    const previous = { swipe_id: message.swipe_id, extra: message.extra };
    const next = message.swipes.length;
    // ST's saveReply('swipe') appends the slot itself, including swipe_info.
    message.swipe_id = next;
    message.extra = { ...message.extra };
    for (const field of ['reasoning', 'reasoning_duration', 'reasoning_signature', 'display_text', 'token_count', 'memory']) {
        delete message.extra[field];
    }
    try {
        await context.generate('swipe', options);
    } finally {
        // A request can be cancelled before saveReply ever runs.
        if (message.swipe_id === next && typeof message.swipes[next] !== 'string') {
            Object.assign(message, previous);
        }
    }
}
