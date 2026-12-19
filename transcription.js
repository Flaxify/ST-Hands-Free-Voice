import { PROVIDERS } from './constants.js';
import { runtimeState } from './state.js';
import { getEffectiveEndpoint, getSettings } from './settings.js';
import { getContext, sendMessageAsUser } from './sillytavern.js';
import { renderHandsFreeControls } from './ui.js';
import { reportSetupError } from './validation.js';

function getRecordingFormat(type) {
    const mime = type.split(';')[0].trim().toLowerCase();
    switch (mime) {
        case 'audio/mp4':
        case 'audio/x-m4a':
        case 'audio/m4a': return 'm4a';
        case 'audio/ogg': return 'ogg';
        case 'audio/wav':
        case 'audio/x-wav': return 'wav';
        case 'audio/mpeg': return 'mp3';
        case 'audio/aac': return 'aac';
        case 'audio/flac': return 'flac';
        default: return 'webm';
    }
}

export async function transcribeAndSend(audioBlob, stopListening) {
    // Keep endpoint, credentials and model together across async audio encoding.
    const { provider: providerId, api_key, model, transcription_language, quote_speech } = getSettings();
    const provider = PROVIDERS[providerId];

    if (providerId !== 'local' && !api_key?.trim()) {
        reportSetupError('API key missing for the selected speech-to-text provider. Add it in the extension settings.');
        stopListening();
        return;
    }

    const endpoint = getEffectiveEndpoint();
    if (!endpoint) {
        reportSetupError('Local/custom speech-to-text endpoint is missing or invalid. Check the endpoint URL in the extension settings.');
        stopListening();
        return;
    }

    const providerFormat = provider?.format ?? 'multipart';
    const format = getRecordingFormat(audioBlob.type);
    // Omit the language entirely in Auto mode for both request formats.
    const language = transcription_language || undefined;

    console.log(`🎙️ Transcribing via ${providerId} (${providerFormat}), blob: ${audioBlob.size} bytes`);

    let res;
    try {
        runtimeState.isTranscribing = true;
        renderHandsFreeControls();

        if (providerFormat === 'json_base64') {
            // ── OpenRouter: JSON body with base64-encoded audio ──────────────
            const arrayBuffer = await audioBlob.arrayBuffer();
            const bytes = new Uint8Array(arrayBuffer);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            const base64 = btoa(binary);

            res = await fetch(`${endpoint}/audio/transcriptions`, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${api_key.trim()}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    input_audio: { data: base64, format },
                    model,
                    language
                })
            });
        } else {
            // ── Groq / Local / OpenAI-compatible: multipart FormData ─────────
            const formData = new FormData();
            formData.append("file", audioBlob, `recording.${format}`);
            formData.append("model", model);
            if (language) formData.append("language", language);
            const headers = api_key?.trim()
                ? { "Authorization": `Bearer ${api_key.trim()}` }
                : {};

            res = await fetch(`${endpoint}/audio/transcriptions`, {
                method: "POST",
                headers,
                body: formData
            });
        }

        if (!res.ok) {
            console.error(`❌ Speech-to-text API error ${res.status}`);
            stopListening();
            return;
        }

        const data = await res.json();
        let transcribed = (data.text || data.transcript || '').trim();

        if (transcribed) {
            if (quote_speech) {
                transcribed = `"${transcribed}"`;
            }
            await sendMessageAsUser(transcribed);
            // Trigger character response
            await getContext().generate('normal');
        } else {
            console.log("🔇 No speech recognized in audio");
        }
    } catch (err) {
        console.error("❌ Whisper API error:", err);
    } finally {
        runtimeState.isTranscribing = false;
        renderHandsFreeControls();
    }

    stopListening();
}
