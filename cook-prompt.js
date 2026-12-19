/** Append a Cook-only continuation message to a Chat Completion request. */
export function appendCookNudge(payload, role, text, type = 'normal') {
    if (payload?.type !== type || !Array.isArray(payload.messages)) return false;
    if (!['system', 'user', 'double'].includes(role)) return false;
    const content = typeof text === 'string' ? text.trim() : '';
    if (!content) return false;

    const lastDialogue = payload.messages.findLast(message =>
        ['user', 'assistant', 'tool', 'function'].includes(message?.role));
    if (lastDialogue?.role !== 'assistant' || lastDialogue.tool_calls?.length || lastDialogue.function_call) return false;

    const last = payload.messages.at(-1);
    const nudgeRole = role === 'double' ? 'system' : role;
    const additions = last?.role === nudgeRole && last.content === content
        ? []
        : [{ role: nudgeRole, content }];
    if (role === 'double') additions.push({ role: 'user', content: '' });
    if (!additions.length) return false;

    // Double mode keeps the instruction separate from a genuinely empty user turn.
    // Both messages exist only in the outgoing request, not the persistent chat.
    payload.messages = [...payload.messages, ...additions];
    return true;
}
