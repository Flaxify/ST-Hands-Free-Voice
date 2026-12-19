import { runtimeState } from './state.js';
import { getSettings } from './settings.js';
import { startVoiceDetection, stopListening, stopMicrophone } from './audio.js';
import { eventSource, event_types, generateSwipe, getContext, isGenerating, isTTSPlaybackActive, sendMessageAsUser } from './sillytavern.js';
import { transcribeAudio } from './transcription.js';
import { forceHandsFreeOff, renderHandsFreeControls } from './ui.js';
import { reportSetupError, validateSetupBeforeListening } from './validation.js';
import { appendCookNudge } from './cook-prompt.js';
import { isEmptyReply } from './empty-reply.js';

export function sameChat(a, b) {
    return a.chatId === b.chatId && a.groupId === b.groupId
        && (a.groupId != null || a.characterId === b.characterId);
}

function hasDraft() {
    return !!(document.getElementById('send_textarea')?.value?.trim()
        || document.getElementById('file_form_input')?.files?.length);
}

function isCurrent(context, signal) {
    return !signal.aborted && getSettings().enabled && sameChat(context, getContext());
}

export async function onTTSPlaybackEnded() {
    if (!getSettings().enabled || runtimeState.storywriter || runtimeState.capture || isTTSPlaybackActive()) return;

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
        void autoContinue();
    }, getSettings().delay * 1000);
}

async function handleRecording(blob, context, signal) {
    let stage = 'Transcription';
    try {
        if (!isCurrent(context, signal)) return;
        if (hasDraft()) return pauseForDraft();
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
        // The voice message is already in chat. Skip ST's send-if-empty fallback.
        await generateReply(context, signal, { automatic_trigger: true });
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
    reportSetupError('Hands-Free stopped to protect an unsent draft or attachment. Send or clear it before enabling voice again.');
    return forceHandsFreeOff('unsent draft');
}

async function generateReply(context, signal, options, cook) {
    const before = context.chat?.length;
    let interrupted = false;
    const interrupt = () => { interrupted = true; };
    const events = [
        event_types.GENERATION_STOPPED, event_types.MESSAGE_SWIPED,
        event_types.MESSAGE_DELETED, event_types.MESSAGE_SENT
    ].filter(Boolean);
    const valid = () => !interrupted && isCurrent(context, signal) && !isGenerating();
    for (const event of events) eventSource.on(event, interrupt);

    try {
        await context.generate('normal', options);
        // Wait for the complete stream, including ST's own auto-swipes. Never
        // reroll an older message when no new assistant turn was stored.
        if (!valid() || before === undefined || context.chat.length <= before) return;
        const message = context.chat.at(-1);
        if (getContext().chat?.at(-1) !== message || !isEmptyReply(message, context)) return;
        if (hasDraft()) return pauseForDraft();

        // One extra request at most, scoped to this reply and this chat.
        if (cook) {
            cook.type = 'swipe';
            cook.injected = false;
        }
        await generateSwipe(context, message, options);
        if (valid() && context.chat.at(-1) === message && isEmptyReply(message, context)) {
            reportSetupError('The reply and its automatic swipe both had no text to read. Hands-Free is off.');
            await forceHandsFreeOff('empty swipe');
        }
    } finally {
        for (const event of events) eventSource.removeListener(event, interrupt);
    }
}

export async function autoContinue(story = null) {
    if (runtimeState.storywriter !== story) return;
    const signal = story?.controller.signal ?? runtimeState.capture?.signal;
    if (!signal || runtimeState.isCooking || !getSettings().enabled) return;
    runtimeState.isCooking = true;
    const context = getContext();
    const readyEvent = event_types.CHAT_COMPLETION_SETTINGS_READY;
    let listener;
    const cook = { type: 'normal', injected: false };

    try {
        // Finish microphone cleanup before triggering a new generation.
        if (!story) await stopMicrophone();
        if (!isCurrent(context, signal)) return;

        // Never submit an unsent manual draft as part of Cook.
        if (hasDraft()) return pauseForDraft();

        const { cook_nudge_role: role, cook_nudge_text: text } = getSettings();

        const useNudge = context.mainApi === 'openai' && ['system', 'user', 'double'].includes(role) && !!text?.trim();
        if (useNudge) {
            if (readyEvent) {
                listener = payload => {
                    if (cook.injected || !isCurrent(context, signal)) return;
                    if (appendCookNudge(payload, role, text, cook.type)) {
                        cook.injected = true;
                        console.log(`[Hands-Free Voice] Cook nudge attached (${role})`);
                    }
                };
                eventSource.on(readyEvent, listener);
            } else {
                console.warn('[Hands-Free Voice] Chat Completion request hook unavailable; using legacy Cook.');
            }
        }

        // A send-if-empty user message would prevent the Cook nudge from attaching.
        // Preserve the original generation options for legacy Cook.
        const options = listener || story ? { automatic_trigger: true } : undefined;
        if (story && context.groupId != null) {
            // A group can normally generate several replies in a single turn.
            // Keep the last active speaker, or use the first enabled member.
            const group = context.groups.find(g => g.id === context.groupId);
            const members = group.members.filter(id => !group.disabled_members?.includes(id));
            const speaker = context.chat.at(-1)?.original_avatar;
            const avatar = members.includes(speaker) ? speaker : members[0];
            const index = context.characters.findIndex(c => c.avatar === avatar);
            if (index < 0) throw new Error('No active group speaker');
            options.force_chid = index;
        }
        await generateReply(context, signal, options, cook);
    } catch {
        if (!isCurrent(context, signal)) return;
        reportSetupError('Auto-continue failed. Hands-Free is off.');
        await forceHandsFreeOff('auto-continue failed');
    } finally {
        if (listener) eventSource.removeListener(readyEvent, listener);
        runtimeState.isCooking = false;
        if (!story && !signal.aborted) await stopListening();
    }
}
