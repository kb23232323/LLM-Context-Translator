export const key = 'llmTranslatorPlus';
export const privateFields = ['customApiKey', 'customHeaders', 'customBody', 'customUrl'];
export const promptKeys = [
    'systemPrompt',
    'translatePrompt',
    'inputTranslatePrompt',
    'prefillEnabled',
    'prefillContent',
];

export function clean(data, defaults, keys = Object.keys(defaults)) {
    const out = {};
    for (const k of keys) {
        const v = data?.[k];
        if (typeof v !== typeof defaults[k]) continue;
        if (typeof v === 'number' && !Number.isFinite(v)) continue;
        out[k] = v;
    }
    return out;
}

export function parseBackup(data, defaults) {
    const fields = clean(data?.settings ?? data, defaults);
    const single = typeof data?.name === 'string' && data.systemPrompt;
    const presets = {};
    for (const [name, value] of Object.entries(single ? { [data.name]: data } : (data?.presets ?? {}))) {
        if (!name.trim() || Object.hasOwn(Object.prototype, name)) continue;
        const prompt = clean(value, defaults, promptKeys);
        if (Object.keys(prompt).length) presets[name] = prompt;
    }
    if (!Object.keys(fields).length && !Object.keys(presets).length)
        throw Error('호환되는 설정이나 프리셋이 없습니다.');
    if (fields.apiProvider === 'vertex') fields.apiProvider = 'vertexai';
    const voices = Object.fromEntries(
        Object.entries(data?.voices ?? {}).filter(([k, v]) => /^(card|group):./.test(k) && typeof v === 'string'),
    );
    return { settings: single ? {} : fields, presets, voices };
}

export function portable(settings, presets, voices = {}) {
    const copy = { ...settings };
    for (const k of privateFields) delete copy[k];
    return { version: '2.2.3', settings: copy, presets, voices: { ...voices } };
}
