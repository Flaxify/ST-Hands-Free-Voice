/** Append a Cook-only continuation message to a Chat Completion request. */
export function appendCookNudge(payload, role, text) {
    if (payload?.type !== 'normal' || !Array.isArray(payload.messages)) return false;
    if (role !== 'system' && role !== 'user') return false;
    const content = typeof text === 'string' ? text.trim() : '';
    if (!content) return false;

    const lastDialogue = payload.messages.findLast(message =>
        ['user', 'assistant', 'tool', 'function'].includes(message?.role));
    if (lastDialogue?.role !== 'assistant' || lastDialogue.tool_calls?.length || lastDialogue.function_call) return false;

    const last = payload.messages.at(-1);
    if (last?.role === role && last.content === content) return false;

    // This is the outgoing request only, not SillyTavern's persistent chat.
    payload.messages = [...payload.messages, { role, content }];
    return true;
}
