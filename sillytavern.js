import { eventSource, event_types, sendMessageAsUser } from '../../../../script.js';

export { eventSource, event_types, sendMessageAsUser };

export function getContext() {
    return SillyTavern.getContext();
}

export function isTTSPlaybackActive() {
    const audio = document.getElementById('tts_audio');
    return !!(audio && !audio.paused && !audio.ended);
}
