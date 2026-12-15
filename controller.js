import { runtimeState } from './state.js';
import { getSettings } from './settings.js';
import { startVoiceDetection, stopListening } from './audio.js';
import { eventSource, event_types, getContext } from './sillytavern.js';
import { appendCookNudge } from './cook-prompt.js';

function sameChat(a, b) {
    return a.chatId === b.chatId && a.characterId === b.characterId && a.groupId === b.groupId;
}

export async function onTTSPlaybackEnded() {
    if (!getSettings().enabled) return;
    const context = getContext();
    await startVoiceDetection();
    if (!getSettings().enabled || !runtimeState.isListening || !sameChat(context, getContext())) return;

    // Start silence timeout — if user never speaks, start a new character turn.
    if (runtimeState.silenceTimer) clearTimeout(runtimeState.silenceTimer);
    runtimeState.silenceTimer = setTimeout(() => {
        runtimeState.silenceTimer = null;
        if (!runtimeState.isListening || !getSettings().enabled) return;
        console.log("⏰ No speech detected – auto-continuing");
        void autoContinue().catch(error => console.error('[Hands-Free Voice] Cook failed:', error));
    }, getSettings().delay * 1000);
}

export async function autoContinue() {
    if (runtimeState.isCooking || !getSettings().enabled) return;
    runtimeState.isCooking = true;
    const context = getContext();
    const readyEvent = event_types.CHAT_COMPLETION_SETTINGS_READY;
    let listener;

    try {
        // Finish microphone cleanup before triggering a new generation.
        await stopListening();
        if (!getSettings().enabled || !sameChat(context, getContext())) return;

        // Never submit an unsent manual draft as part of Cook.
        if (document.getElementById('send_textarea')?.value?.trim()) return;

        const { cook_nudge_role: role, cook_nudge_text: text } = getSettings();

        if (context.mainApi === 'openai' && ['system', 'user', 'double'].includes(role) && text?.trim()) {
            if (readyEvent) {
                let injected = false;
                listener = payload => {
                    if (injected || !getSettings().enabled || !sameChat(context, getContext())) return;
                    if (appendCookNudge(payload, role, text)) {
                        injected = true;
                        console.log(`[Hands-Free Voice] Cook nudge attached (${role})`);
                    }
                };
                eventSource.on(readyEvent, listener);
            } else {
                console.warn('[Hands-Free Voice] Chat Completion request hook unavailable; using legacy Cook.');
            }
        }

        // A normal generation creates a new assistant message for TTS.
        await context.generate('normal');
    } finally {
        if (listener) eventSource.removeListener(readyEvent, listener);
        runtimeState.isCooking = false;
    }
}
