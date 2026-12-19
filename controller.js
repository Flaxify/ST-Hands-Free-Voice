import { runtimeState } from './state.js';
import { getSettings } from './settings.js';
import { startVoiceDetection, stopListening, stopMicrophone } from './audio.js';
import { eventSource, event_types, getContext, isTTSPlaybackActive, sendMessageAsUser } from './sillytavern.js';
import { transcribeAudio } from './transcription.js';
import { forceHandsFreeOff, renderHandsFreeControls } from './ui.js';
import { reportSetupError, validateSetupBeforeListening } from './validation.js';
import { appendCookNudge } from './cook-prompt.js';

function sameChat(a, b) {
    return a.chatId === b.chatId && a.characterId === b.characterId && a.groupId === b.groupId;
}

function hasDraft() {
    return !!document.getElementById('send_textarea')?.value?.trim();
}

function isCurrent(context, signal) {
    return !signal.aborted && getSettings().enabled && sameChat(context, getContext());
}

export async function onTTSPlaybackEnded() {
    if (!getSettings().enabled || runtimeState.capture || isTTSPlaybackActive()) return;

    // Reserve this turn before the permission prompt. Its signal follows the audio
    // all the way to the chat, even across a quick disable and re-enable.
    const context = getContext();
    const capture = new AbortController();
    runtimeState.capture = capture;
    const { signal } = capture;
    await startVoiceDetection(signal, blob => handleRecording(blob, context, signal));
    if (signal.aborted) return;
    if (!isCurrent(context, signal)) return stopListening();

    runtimeState.silenceTimer = setTimeout(() => {
        if (signal.aborted) return;
        runtimeState.silenceTimer = null;
        if (!isCurrent(context, signal) || isTTSPlaybackActive()) return stopListening();
        if (!runtimeState.isListening || runtimeState.recorder) return;
        void autoContinue().catch(error => console.error('[Hands-Free Voice] Cook failed:', error));
    }, getSettings().delay * 1000);
}

async function handleRecording(blob, context, signal) {
    let stage = 'Transcription';
    try {
        if (!isCurrent(context, signal)) return;
        if (!validateSetupBeforeListening()) return forceHandsFreeOff('invalid setup');

        runtimeState.isTranscribing = true;
        renderHandsFreeControls();
        const text = blob.size ? await transcribeAudio(blob, signal) : '';
        if (!isCurrent(context, signal)) return;
        if (!text) {
            // An empty result produces no TTS ended event to reopen the mic.
            await stopListening();
            return onTTSPlaybackEnded();
        }

        // SillyTavern's normal generation also reads the manual input field.
        if (hasDraft()) return pauseForDraft();
        stage = 'Sending the voice message';
        await sendMessageAsUser(text);
        if (!isCurrent(context, signal)) return;
        if (hasDraft()) return pauseForDraft();

        runtimeState.isTranscribing = false;
        renderHandsFreeControls();
        stage = 'Generating a reply';
        await context.generate('normal');
    } catch (error) {
        if (!isCurrent(context, signal)) return;
        const status = Number.isInteger(error?.status) ? ` (HTTP ${error.status})` : '';
        reportSetupError(`${stage} failed${status}. Hands-Free is off.`);
        await forceHandsFreeOff('voice request failed');
    } finally {
        if (!signal.aborted) await stopListening();
    }
}

function pauseForDraft() {
    reportSetupError('Hands-Free stopped to protect an unsent draft. Finish or clear it before enabling voice again.');
    return forceHandsFreeOff('unsent draft');
}

export async function autoContinue() {
    const signal = runtimeState.capture?.signal;
    if (!signal || runtimeState.isCooking || !getSettings().enabled) return;
    runtimeState.isCooking = true;
    const context = getContext();
    const readyEvent = event_types.CHAT_COMPLETION_SETTINGS_READY;
    let listener;

    try {
        // Finish microphone cleanup before triggering a new generation.
        await stopMicrophone();
        if (!isCurrent(context, signal)) return;

        // Never submit an unsent manual draft as part of Cook.
        if (hasDraft()) return pauseForDraft();

        const { cook_nudge_role: role, cook_nudge_text: text } = getSettings();

        if (context.mainApi === 'openai' && ['system', 'user', 'double'].includes(role) && text?.trim()) {
            if (readyEvent) {
                let injected = false;
                listener = payload => {
                    if (injected || !isCurrent(context, signal)) return;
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
        if (!signal.aborted) await stopListening();
    }
}
