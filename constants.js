export const MODULE_NAME = "HandsFreeVoice";

export const PROVIDERS = {
    openrouter: {
        label: "OpenRouter",
        endpoint: "https://openrouter.ai/api/v1",
        defaultModel: "openai/whisper-large-v3-turbo",
        format: "json_base64"
    },
    groq: {
        label: "Groq",
        endpoint: "https://api.groq.com/openai/v1",
        defaultModel: "whisper-large-v3-turbo",
        format: "multipart"
    },
    local: {
        label: "Local / Custom",
        endpoint: "",
        defaultModel: "whisper-1",
        format: "multipart"
    }
};

export const defaultSettings = Object.freeze({
    enabled: false,
    provider: "openrouter",
    api_key: "",
    model: "openai/whisper-large-v3-turbo",
    custom_endpoint: "",
    // Timing
    delay: 5,           // seconds of initial silence before auto-continue
    speech_pause: 1.5,  // seconds of in-speech silence before recording cutoff
    max_recording: 120, // seconds maximum recording length (safety cap)
    volume_threshold: 25, // analyser volume required to detect speech
    // Cook (Chat Completion only)
    cook_nudge_role: 'system',
    cook_nudge_text: '[Continue your last message without repeating its original content.]',
    // Formatting
    quote_speech: false // wrap transcribed text in quotation marks
});

export const VOLUME_THRESHOLD = 25;

export const UI_SELECTORS = Object.freeze({
    chatbarButton: '#handsfree_voice_button',
    enabledToggle: '#hf_enabled',
    primaryChatbarContainer: '#send_but_sheld',
    fallbackChatbarContainer: '#rightSendForm'
});
