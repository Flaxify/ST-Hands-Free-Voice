import { MODULE_NAME, PROVIDERS, TRANSCRIPTION_LANGUAGES, defaultSettings } from './constants.js';

let settings = {};

export function initializeSettings(context) {
    if (!context.extensionSettings[MODULE_NAME]) {
        context.extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    settings = context.extensionSettings[MODULE_NAME];

    migrateOldEndpointSetting();
    applyDefaultSettings();
    if (!TRANSCRIPTION_LANGUAGES.includes(settings.transcription_language)) {
        settings.transcription_language = defaultSettings.transcription_language;
    }

    return settings;
}

export function getSettings() {
    return settings;
}

// Keep the active fields compatible with existing installations. Only inactive
// providers need a saved profile, so clearing a key leaves no stale copy.
export function selectProvider(next) {
    if (next === settings.provider || !Object.hasOwn(PROVIDERS, next)) return;
    const profiles = settings.provider_profiles ??= {};
    if (Object.hasOwn(PROVIDERS, settings.provider)) {
        profiles[settings.provider] = { api_key: settings.api_key, model: settings.model };
    }
    settings.provider = next;
    settings.api_key = profiles[next]?.api_key ?? '';
    settings.model = profiles[next]?.model ?? PROVIDERS[next].defaultModel;
    delete profiles[next];
}

export function setCustomEndpoint(endpoint) {
    if (settings.provider === 'local' && settings.custom_endpoint && settings.api_key) {
        // Editing the path on one server is fine. Never carry its key to a new host.
        try {
            if (new URL(settings.custom_endpoint).origin !== new URL(endpoint).origin) {
                settings.api_key = '';
            }
        } catch {
            settings.api_key = '';
        }
    }
    settings.custom_endpoint = endpoint;
}

export function getEffectiveEndpoint() {
    const provider = PROVIDERS[settings.provider];
    if (!provider) return '';
    return settings.provider === 'local'
        ? (settings.custom_endpoint || '').replace(/\/$/, '')
        : provider.endpoint;
}

function migrateOldEndpointSetting() {
    if (settings.endpoint !== undefined && settings.provider === undefined) {
        const ep = settings.endpoint || '';
        if (ep.includes('openrouter.ai')) settings.provider = 'openrouter';
        else if (ep.includes('groq.com'))  settings.provider = 'groq';
        else { settings.provider = 'local'; settings.custom_endpoint = ep; }
        delete settings.endpoint;
    }
}

function applyDefaultSettings() {
    Object.keys(defaultSettings).forEach(key => {
        if (settings[key] === undefined) settings[key] = defaultSettings[key];
    });
}
