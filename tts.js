import { runtimeState } from './state.js';
import { getSettings } from './settings.js';
import { onTTSPlaybackEnded } from './controller.js';
import { stopListening } from './audio.js';
import { trackNarration } from './storywriter.js';

/**
 * Wait for ST's <audio id="tts_audio"> element to appear in the DOM,
 * then attach ended/play listeners so we know when speech truly stops.
 */
export function hookAudioElement() {
    const audio = document.getElementById('tts_audio');
    if (!audio) {
        setTimeout(hookAudioElement, 500);
        return;
    }

    trackNarration(audio);
    audio.addEventListener('play', () => {
        if (runtimeState.ttsEndTimer) {
            clearTimeout(runtimeState.ttsEndTimer);
            runtimeState.ttsEndTimer = null;
        }
        // Another chunk may start after the previous 500 ms grace period.
        if (runtimeState.capture && !runtimeState.isTranscribing) void stopListening();
    });

    audio.addEventListener('ended', () => {
        if (!getSettings().enabled || runtimeState.storywriter) return;
        if (runtimeState.ttsEndTimer) clearTimeout(runtimeState.ttsEndTimer);
        runtimeState.ttsEndTimer = setTimeout(() => {
            runtimeState.ttsEndTimer = null;
            void onTTSPlaybackEnded();
        }, 500);
    });

    console.log("🔊 Hands-Free Voice: hooked into #tts_audio element");
}
