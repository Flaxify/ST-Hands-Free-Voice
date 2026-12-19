// Look only at the final reply. SillyTavern normally keeps reasoning separately
// in extra.reasoning, but some providers leave complete or truncated tags in mes.
function hasText(value, context) {
    if (typeof value !== 'string') return false;
    let text = value.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
    if (!text) return false;
    if (text.startsWith('<')) {
        text = text.replace(/<(think|thinking|reasoning|analysis)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '').trim();
    }
    if (text && context.parseReasoningFromString) {
        text = context.parseReasoningFromString(text)?.content ?? text;
    }
    return !!text.trim();
}

export function isEmptyReply(message, context) {
    if (!message || message.is_user || message.is_system || message.is_tool) return false;
    const extra = message.extra ?? {};
    if (extra.isSmallSys || extra.swipeable === false || extra.tool_invocations?.length
        || message.tool_calls?.length || message.function_call || extra.media?.length
        || extra.image || extra.files?.length || extra.file) return false;
    if (typeof message.mes !== 'string' && message.mes != null) return false;
    if (message.mes === undefined && !extra.reasoning) return false;

    const placeholder = message.mes?.trim() === '...' && !!extra.reasoning;
    return (placeholder || !hasText(message.mes, context)) && !hasText(extra.display_text, context);
}
