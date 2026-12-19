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
