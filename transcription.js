import { PROVIDERS } from './constants.js';
import { getEffectiveEndpoint, getSettings } from './settings.js';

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

export async function transcribeAudio(audioBlob, signal) {
    // Keep endpoint, credentials and model together across async audio encoding.
    const { provider, api_key, model, transcription_language, quote_speech } = getSettings();
    const endpoint = getEffectiveEndpoint();
    const format = getRecordingFormat(audioBlob.type);
    // Omit the language entirely in Auto mode for both request formats.
    const language = transcription_language || undefined;
    const headers = api_key?.trim() ? { Authorization: `Bearer ${api_key.trim()}` } : {};
    let body;

    if (PROVIDERS[provider].format === 'json_base64') {
        const bytes = new Uint8Array(await audioBlob.arrayBuffer());
        signal.throwIfAborted();
        let binary = '';
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify({
            input_audio: { data: btoa(binary), format },
            model,
            language
        });
    } else {
        body = new FormData();
        body.append('file', audioBlob, `recording.${format}`);
        body.append('model', model);
        if (language) body.append('language', language);
    }

    const res = await fetch(`${endpoint}/audio/transcriptions`, { method: 'POST', headers, body, signal });
    if (!res.ok) {
        const error = new Error('Transcription failed');
        error.status = res.status;
        throw error;
    }

    const data = await res.json();
    const transcript = data.text ?? data.transcript;
    if (typeof transcript !== 'string') throw new Error('Invalid transcription response');
    const text = transcript.trim();
    return text && quote_speech ? `"${text}"` : text;
}
