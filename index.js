// ===================================================================
// LLM 번역기 Plus - 컨텍스트 기반 지능형 번역기
// ===================================================================
// LLM 번역기 기반 확장판. 페르소나, 캐릭터 설정,
// 채팅 히스토리를 활용한 컨텍스트 기반 지능형 번역
// ===================================================================

import {
    eventSource,
    event_types,
    getRequestHeaders,
    saveSettingsDebounced,
    saveSettings as persistAccount,
    substituteParams,
    updateMessageBlock,
} from '../../../../script.js';

import { yaml } from '../../../../lib.js';
import { key, privateFields, parseBackup, portable, promptKeys } from './storage.js';
import { extension_settings, getContext } from '../../../extensions.js';
import { getRegexScripts, RegexProvider } from '../../regex/engine.js';
import { oai_settings } from '../../../openai.js';
import { SECRET_KEYS, secret_state, readSecretState } from '../../../secrets.js';
import { POPUP_TYPE, callGenericPopup } from '../../../popup.js';

const STORAGE_KEY = 'llm_translator_plus_settings';
const PRESETS_KEY = 'llm_translator_plus_presets';
const CUSTOM_MODEL_VALUE = '__custom__';
// 디버그 모드
let isDebugMode = false;

function debugLog(...args) {
    if (isDebugMode) {
        console.log('[LLM번역기+]', ...args);
    }
}

// === 기본 프롬프트 ===
const OLD_DEFAULT_SYSTEM_PROMPT =
    'You are a professional translator. Translate the given text naturally and accurately while preserving the original tone, style, and meaning. Consider the character descriptions and conversation context provided for better translation quality.';
const OLD_DEFAULT_TRANSLATE_PROMPT = 'Translate the following text to Korean:';
const OLD_DEFAULT_INPUT_PROMPT = 'Translate the following text to English:';

// targetLanguage가 null이면 대상 언어를 요청 프롬프트에서 받는 범용 버전 (입력 번역용)
function buildSystemPrompt(targetLanguage, extraRules = '') {
    const intro = targetLanguage
        ? `Translate the text the user gives you into ${targetLanguage} so it reads as if it were originally written by a skilled native ${targetLanguage} novelist.`
        : 'Translate the text the user gives you into the target language stated in their request, so it reads as if it were originally written by a skilled native novelist of that language.';
    targetLanguage = targetLanguage || 'target-language';
    return `You are an expert literary translator specializing in roleplay, web novels and interactive fiction. You are translating a roleplay between the character {{char}} and the user {{user}}. ${intro}

## Output
- Output ONLY the translated text. No preface, notes, explanations, alternatives, or quotation marks around the whole output.
- Translate the entire text. Never summarize, skip, continue the story, or reply to it as a character.

## Fidelity and style
- Preserve meaning, nuance, tone, register and emotional intensity. Prefer natural phrasing over literal word-for-word translation.
- Keep each character's voice consistent: formality level, speech habits, dialect, verbal tics and how they address others. Infer how {{char}} and {{user}} relate to each other from the character info, persona and previous conversation below.
- Render onomatopoeia, interjections, idioms and jokes with natural ${targetLanguage} equivalents.
- This is fiction. Translate mature, violent or explicit content faithfully, without censoring, softening or adding anything.
- Keep names consistent with the reference context; do not translate a name differently from one message to the next.${extraRules ? '\n' + extraRules : ''}

## Formatting (strict)
- Keep the exact structure: line breaks, blank lines, paragraph order, markdown (*actions*, **bold**, _italics_, > quotes, lists, headings) and quotation-mark style around dialogue.
- Placeholders like [[CODE_0]] stand for code/HTML that must not change. Copy them exactly, each on its own line, in the same position.
- Leave HTML/XML tags and their attributes, URLs, {{macros}}, variables and code untouched. Translate only the human-readable text between tags.

## Reference context
The blocks below are for reference only. Use them to understand names, relationships, speech styles and tone. Never translate or output them.

<character name="{{char}}">
{{char_description}}

Personality: {{char_personality}}
</character>

<user_persona name="{{user}}">
{{persona}}
</user_persona>

<previous_conversation>
{{chat_history}}
</previous_conversation>`;
}

// 비활성화된 컨텍스트로 비어버린 참고 블록 정리
function cleanupEmptyContextBlocks(text) {
    if (!text) return text;
    return String(text)
        .replace(/^Personality:[ \t]*$/gm, '')
        .replace(/<(character|user_persona|previous_conversation)\b[^>]*>\s*<\/\1>/g, '')
        .replace(/\n\s*\n(<\/(?:character|user_persona|previous_conversation)>)/g, '\n$1')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

const KOREAN_RULES = `- Korean: choose 반말/존댓말 and pronouns (너/당신/그대, 나/저) according to each speaker's relationship and keep them consistent with previous messages. Avoid translationese such as overusing 그/그녀, 당신, passive voice and "~하는 것이다". Drop pronouns where Korean naturally would.`;

const DEFAULT_SYSTEM_PROMPT = buildSystemPrompt('Korean', KOREAN_RULES);

// 입력 번역 전용 시스템 프롬프트 - AI 응답용 프롬프트는 "한국어로" 번역하라고 되어 있어서
// 입력 번역에 그대로 쓰면 한국어를 한국어로 번역해버림
const INPUT_SYSTEM_PROMPT = buildSystemPrompt(
    null,
    `- The text is a message written by {{user}}. Translate it as {{user}}'s own words in first person; never reply to it, answer it, or write {{char}}'s response.
- Always output the result in the target language named in the request, never in the source language, even if the text is short or mixes languages.`,
);
const DEFAULT_TRANSLATE_PROMPT =
    'Translate the following message from the roleplay between {{char}} and {{user}} into Korean. Output only the translation.';
const DEFAULT_INPUT_PROMPT =
    "Translate the following message that {{user}} is sending to {{char}} into English, keeping {{user}}'s writing style, tone and formatting. Output only the translation.";

// === 내장 언어 프리셋 ===
const BUILTIN_PRESETS = {
    '[기본] 영어 ↔ 한국어': {
        systemPrompt: buildSystemPrompt(
            'Korean',
            KOREAN_RULES +
                `
- Source is English: restructure sentences into natural Korean word order instead of mirroring English syntax. Convert English honorifics/titles (Mr., Lady, Sir) into fitting Korean forms.`,
        ),
        translatePrompt:
            'Translate the following English message from the roleplay between {{char}} and {{user}} into Korean. Output only the translation.',
        inputTranslatePrompt:
            "Translate the following message that {{user}} is sending to {{char}} into natural, fluent English that matches the tone of the story, keeping {{user}}'s writing style and formatting. Output only the translation.",
        prefillEnabled: false,
        prefillContent: '',
    },
    '[기본] 중국어 ↔ 한국어': {
        systemPrompt: buildSystemPrompt(
            'Korean',
            KOREAN_RULES +
                `
- Source is Chinese: write Chinese personal and place names in their Korean Sino-Korean reading (e.g., 林黛玉 → 임대옥) unless the context clearly uses another form, and stay consistent. Translate 成语 and wuxia/xianxia terms (江湖, 师兄, 丹田 등) into natural Korean equivalents commonly used in Korean web novels (강호, 사형, 단전).
- Chinese status panels, labels and tables between tags: translate the visible text only, keep the markup.`,
        ),
        translatePrompt:
            'Translate the following Chinese message from the roleplay between {{char}} and {{user}} into Korean. Output only the translation.',
        inputTranslatePrompt:
            "Translate the following message that {{user}} is sending to {{char}} into natural, fluent Simplified Chinese that matches the tone of the story, keeping {{user}}'s writing style and formatting. Output only the translation.",
        prefillEnabled: false,
        prefillContent: '',
    },
    '[기본] 일본어 ↔ 한국어': {
        systemPrompt: buildSystemPrompt(
            'Korean',
            KOREAN_RULES +
                `
- Source is Japanese: map keigo/casual speech to 존댓말/반말 faithfully. Keep honorific suffixes (-さん, -ちゃん, -先輩) as natural Korean (씨, -짱, 선배) or keep them in transliteration when the nuance matters; be consistent.
- Write Japanese names in standard Korean transliteration (e.g., 佐藤 → 사토). Render sound effects and 語尾 quirks (~だぞ, ~ですわ, ~のじゃ) as Korean speech styles with an equivalent character feel.`,
        ),
        translatePrompt:
            'Translate the following Japanese message from the roleplay between {{char}} and {{user}} into Korean. Output only the translation.',
        inputTranslatePrompt:
            "Translate the following message that {{user}} is sending to {{char}} into natural, fluent Japanese that matches the tone of the story, keeping {{user}}'s writing style and formatting. Output only the translation.",
        prefillEnabled: false,
        prefillContent: '',
    },
};

function getDefaultSettings() {
    return {
        enabled: true,
        autoTranslate: false,
        autoTranslateUser: false,
        autoTranslateAfterImageGen: false,
        separateImageTranslation: true,
        includePersona: true,
        includeCharDescription: true,
        includeChatHistory: true,
        historyCount: 10,
        apiProvider: 'default',
        apiModel: 'default',
        customModel: '',
        customUrl: '',
        customApiKey: '',
        customHeaders: '',
        customBody: '',
        maxTokens: 4096,
        temperature: 0.3,
        reasoningEffort: 'auto',
        compactContext: false,
        systemPrompt: DEFAULT_SYSTEM_PROMPT,
        translatePrompt: DEFAULT_TRANSLATE_PROMPT,
        inputTranslatePrompt: DEFAULT_INPUT_PROMPT,
        protectCode: true,
        prefillEnabled: false,
        prefillContent: 'Understood. Here is the translation:',
        showInputBtn: true,
        displayMode: 'replace',
        showTranslateBtn: true,
        playSoundOnComplete: false,
        activePreset: '',
        glossary: '',
        vertexai_region: 'global',
    };
}
function getPresetData(source = settings) {
    return Object.fromEntries(promptKeys.map((k) => [k, source[k] ?? defaults[k]]));
}
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function playTranslationCompleteSound() {
    if (!settings.playSoundOnComplete) return;
    if (document.hasFocus()) return;

    const audio = document.getElementById('audio_message_sound');
    if (audio instanceof HTMLAudioElement) {
        audio.volume = 0.8;
        audio.pause();
        audio.currentTime = 0;
        audio.play();
    }
}

const API_MODELS = {
    openai: [
        'gpt-5.2',
        'gpt-5.2-2025-12-11',
        'gpt-5.1',
        'gpt-5.1-2025-11-13',
        'gpt-5',
        'gpt-5-mini',
        'gpt-5-nano',
        'gpt-4o',
        'gpt-4o-2024-11-20',
        'gpt-4o-mini',
        'chatgpt-4o-latest',
        'gpt-4.1',
        'gpt-4.1-mini',
        'gpt-4.1-nano',
        'gpt-4.5-preview',
        'o1',
        'o1-mini',
        'o1-preview',
        'o3',
        'o3-mini',
        'o4-mini',
    ],
    claude: [
        'claude-opus-4-5',
        'claude-sonnet-4-5',
        'claude-haiku-4-5',
        'claude-opus-4-1',
        'claude-opus-4-0',
        'claude-sonnet-4-0',
        'claude-3-7-sonnet-latest',
        'claude-3-7-sonnet-20250219',
        'claude-3-5-sonnet-latest',
        'claude-3-5-sonnet-20241022',
        'claude-3-5-haiku-latest',
        'claude-3-5-haiku-20241022',
        'claude-3-opus-20240229',
        'claude-3-haiku-20240307',
    ],
    makersuite: [
        'gemini-3.1-pro-preview',
        'gemini-3.1-flash-lite-preview',
        'gemini-3-pro-preview',
        'gemini-3-flash-preview',
        'gemini-2.5-pro',
        'gemini-2.5-flash',
        'gemini-2.5-flash-lite',
        'gemini-2.0-flash',
        'gemini-2.0-flash-001',
        'gemini-2.0-flash-exp',
        'gemini-2.0-flash-lite',
        'gemini-2.0-flash-lite-001',
    ],
    vertexai: [
        'gemini-3.1-pro-preview',
        'gemini-3.1-flash-lite-preview',
        'gemini-3-pro-preview',
        'gemini-3-flash-preview',
        'gemini-2.5-pro',
        'gemini-2.5-flash',
        'gemini-2.5-flash-lite',
        'gemini-2.0-flash',
        'gemini-2.0-flash-001',
        'gemini-2.0-flash-exp',
        'gemini-2.0-flash-lite-001',
    ],
    openrouter: [],
    custom: [],
    cohere: ['command-r-plus', 'command-r-plus-08-2024', 'command-r', 'command-a'],
    deepseek: ['deepseek-chat', 'deepseek-reasoner'],
    groq: [
        'qwen/qwen3-32b',
        'deepseek-r1-distill-llama-70b',
        'meta-llama/llama-4-scout-17b-16e-instruct',
        'meta-llama/llama-4-maverick-17b-128e-instruct',
        'llama-3.3-70b-versatile',
        'llama-3.1-8b-instant',
        'gemma2-9b-it',
    ],
};

function hasMacro(text, macroName) {
    const regex = new RegExp(`\\{\\{${macroName}\\}\\}`, 'gi');
    return regex.test(text);
}

function buildChatHistoryText(context, textToTranslate, messageId = -1) {
    if (!settings.includeChatHistory || settings.historyCount <= 0) {
        return '';
    }

    const chat = context.chat || [];
    const endIdx = messageId >= 0 ? messageId : chat.length;
    const count = settings.compactContext ? Math.min(2, settings.historyCount) : settings.historyCount;
    const startIdx = Math.max(0, endIdx - count);
    const historyParts = [];

    for (let i = startIdx; i < endIdx; i++) {
        const msg = chat[i];
        if (!msg || !msg.mes) continue;

        const speaker = msg.name || (msg.is_user ? context.name1 || 'User' : context.name2 || 'Character');
        historyParts.push(`${speaker}: ${stripCodeForContext(msg.mes)}`);
    }

    const history = historyParts.join('\n\n');
    return settings.compactContext ? history.slice(-1500) : history;
}

function replaceMacros(text, context, textToTranslate = '', messageId = -1) {
    if (!text) return text;

    const characterId = context.characterId;
    const characters = context.characters;
    const char =
        characterId !== undefined && characters && characters[characterId] ? characters[characterId] : null;

    const charName = context.name2 || char?.name || 'Character';
    const charDescription = char?.description || '';
    const charPersonality = char?.personality || '';
    const userName = context.name1 || 'User';
    let personaDescription = '';
    try {
        const $personaDesc = $('#persona_description');
        if ($personaDesc.length > 0 && $personaDesc.val()) {
            personaDescription = String($personaDesc.val()).trim();
        }
        if (!personaDescription && window.power_user?.persona_description) {
            personaDescription = window.power_user.persona_description;
        }
    } catch (e) {
        debugLog('페르소나 가져오기 실패:', e);
    }

    let result = text;
    result = result.replace(/\{\{char\}\}/gi, charName);
    result = result.replace(/\{\{user\}\}/gi, userName);

    if (!settings.compactContext && settings.includeCharDescription) {
        result = result.replace(/\{\{char_description\}\}/gi, charDescription);
        result = result.replace(/\{\{char_personality\}\}/gi, charPersonality);
    } else {
        result = result.replace(/\{\{char_description\}\}/gi, '');
        result = result.replace(/\{\{char_personality\}\}/gi, '');
    }

    if (!settings.compactContext && settings.includePersona) {
        result = result.replace(/\{\{persona\}\}/gi, personaDescription);
    } else {
        result = result.replace(/\{\{persona\}\}/gi, '');
    }

    if (settings.includeChatHistory && hasMacro(result, 'chat_history')) {
        const chatHistoryText = buildChatHistoryText(context, textToTranslate, messageId);
        result = result.replace(/\{\{chat_history\}\}/gi, chatHistoryText);
    } else {
        result = result.replace(/\{\{chat_history\}\}/gi, '');
    }

    return result;
}

function voiceScope(context) {
    if (context.groupId != null && context.groupId !== '') return ['group:' + context.groupId, '현재 그룹'];
    const char = context.characters?.[context.characterId];
    if (!char?.avatar) return [];
    return ['card:' + char.avatar, char.name || context.name2 || char.avatar];
}

function syncVoice() {
    const [scope, label] = voiceScope(getContext());
    const input = el('voice');
    input.disabled = !scope;
    input.value = voices[scope] || '';
    el('voice-name').textContent = scope
        ? label + ' · 대사 번역에만 적용'
        : '캐릭터 대화를 열면 입력할 수 있습니다.';
}

function buildContextMessages(context, textToTranslate, messageId = -1) {
    const messages = [];
    const systemPromptRaw = settings.systemPrompt;
    let systemContent = replaceMacros(systemPromptRaw, context, textToTranslate, messageId);

    const usedCharDescMacro =
        hasMacro(systemPromptRaw, 'char_description') || hasMacro(systemPromptRaw, 'char_personality');
    const usedPersonaMacro = hasMacro(systemPromptRaw, 'persona');
    const usedChatHistoryMacro = hasMacro(systemPromptRaw, 'chat_history');

    if (!settings.compactContext && settings.includeCharDescription && !usedCharDescMacro) {
        const characterId = context.characterId;
        const characters = context.characters;

        if (characterId !== undefined && characters && characters[characterId]) {
            const char = characters[characterId];
            let charInfo = '';

            if (char.description) {
                charInfo += `\n\n[Character: ${context.name2 || char.name}]\n${char.description}`;
            }
            if (char.personality) {
                charInfo += `\n\n[Personality]\n${char.personality}`;
            }

            if (charInfo) {
                systemContent += charInfo;
            }
        }
    }

    if (!settings.compactContext && settings.includePersona && !usedPersonaMacro) {
        let personaDescription = '';

        try {
            const $personaDesc = $('#persona_description');
            if ($personaDesc.length > 0 && $personaDesc.val()) {
                personaDescription = String($personaDesc.val()).trim();
            }

            if (!personaDescription && window.power_user?.persona_description) {
                personaDescription = window.power_user.persona_description;
            }
        } catch (e) {
            debugLog('페르소나 가져오기 실패:', e);
        }

        if (context.name1 || personaDescription) {
            systemContent += `\n\n[User: ${context.name1 || 'User'}]`;
            if (personaDescription) {
                systemContent += `\n${personaDescription}`;
            }
        }
    }

    if (settings.includeChatHistory && settings.historyCount > 0 && !usedChatHistoryMacro) {
        const historyText = buildChatHistoryText(context, textToTranslate, messageId);
        if (historyText) {
            // 대화 턴으로 넣으면 모델이 번역 대신 롤플을 이어가는 경우가 있어 참고 자료로 첨부
            systemContent += `\n\n[Previous conversation - reference only, do not translate]\n${historyText}`;
        }
    }

    const [scope] = voiceScope(context);
    const voice = voices[scope]?.trim();
    if (voice && !context.chat?.[messageId]?.is_user) {
        systemContent +=
            '\n\n[Dialogue style for this character or cast]\n' +
            voice +
            '\nApply these preferences only to the indicated speakers’ dialogue. Keep narration and other speakers distinct. Do not add dialogue or print these instructions.';
    }
    messages.push({ role: 'system', content: cleanupEmptyContextBlocks(systemContent) });

    const translatePrompt = replaceMacros(settings.translatePrompt, context, textToTranslate, messageId);
    const translateRequest = `${translatePrompt}\n\n${textToTranslate}`;
    messages.push({ role: 'user', content: translateRequest });

    return messages;
}

// === 코드 블록 / HTML 보호 ===
// JS-Slash-Runner 등이 렌더링하는 코드블록·HTML이 번역 중 깨지지 않도록 플레이스홀더로 치환
const FENCE_REGEX = /(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$)/g;
const OPEN_FENCE_REGEX = /(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*$/;
const HTML_BLOCK_REGEXES = [
    /<!DOCTYPE[\s\S]*?<\/html>/gi,
    /<html\b[\s\S]*?<\/html>/gi,
    /<script\b[\s\S]*?<\/script>/gi,
    /<style\b[\s\S]*?<\/style>/gi,
];
const PLACEHOLDER_REGEX = /\[\[\s*CODE[_\s-]?(\d+)\s*\]\]/gi;

function protectCodeBlocks(text) {
    const blocks = [];
    if (!text) return { text, blocks };

    const keep = (block) => `[[CODE_${blocks.push(block) - 1}]]`;

    if (!settings.protectCode) return { text: String(text).replace(IMAGE_MARKUP, (m) => keep(m)), blocks };
    let result = String(text).replace(FENCE_REGEX, (m, lead, indent) => lead + keep(m.slice(lead.length)));
    // 닫히지 않은 코드블록(스트리밍 중단 등)은 끝까지 보호
    result = result.replace(OPEN_FENCE_REGEX, (m, lead) => {
        blocks.openIndex = blocks.length;
        return lead + keep(m.slice(lead.length));
    });
    for (const re of HTML_BLOCK_REGEXES) {
        result = result.replace(re, (m) => `\n${keep(m)}\n`);
    }
    result = result.replace(IMAGE_MARKUP, (m) => keep(m));
    return { text: result, blocks };
}

function restoreCodeBlocks(text, blocks) {
    if (!blocks.length) return text;
    const used = new Set();
    const openIndex = blocks.openIndex;
    // 빈 줄 정리는 코드 복원 전에 (코드 내부는 건드리지 않음)
    let result = String(text)
        .replace(/\n{3,}/g, '\n\n')
        .replace(PLACEHOLDER_REGEX, (m, idx, offset, str) => {
            const i = Number(idx);
            if (blocks[i] === undefined || used.has(i) || i === openIndex) return '';
            used.add(i);
            // 코드블록 펜스는 줄 시작에 있어야 마크다운이 인식하므로 앞뒤 개행 보장
            const before = offset > 0 && str[offset - 1] !== '\n' ? '\n' : '';
            const nextChar = str[offset + m.length];
            const after = nextChar !== undefined && nextChar !== '\n' ? '\n' : '';
            return before + blocks[i] + after;
        });
    // 모델이 빠뜨린 블록은 원래 순서대로 끝에 붙임
    const missing = blocks.map((b, i) => (used.has(i) || i === openIndex ? null : b)).filter(Boolean);
    // 닫히지 않은 코드블록은 뒤 내용을 전부 삼키므로 항상 맨 끝에
    if (openIndex !== undefined) missing.push(blocks[openIndex]);
    if (missing.length) {
        result = `${result.trimEnd()}\n\n${missing.join('\n\n')}`;
    }
    return result;
}

// 번역문을 텍스트 / 코드 구간으로 분리 (접기·원문병기 모드용)
function splitCodeSegments(text) {
    const segments = [];
    const source = String(text ?? '');
    const re = new RegExp(FENCE_REGEX.source, 'g');
    let last = 0;
    let m;
    const pushText = (t) => {
        if (t.trim()) segments.push({ type: 'text', content: t });
    };
    while ((m = re.exec(source)) !== null) {
        const start = m.index + m[1].length;
        pushText(source.slice(last, start));
        segments.push({ type: 'code', content: m[0].slice(m[1].length) });
        last = re.lastIndex;
    }
    const rest = source.slice(last);
    const open = rest.match(OPEN_FENCE_REGEX);
    if (open) {
        const start = open.index + open[1].length;
        pushText(rest.slice(0, start));
        segments.push({ type: 'code', content: rest.slice(start) });
    } else {
        pushText(rest);
    }
    return segments;
}

// 히스토리/참조용 텍스트에서 코드블록 제거 (토큰 절약 + 혼동 방지)
function stripCodeForContext(text) {
    if (!settings.protectCode || !text) return text;
    let result = String(text)
        .replace(FENCE_REGEX, '$1[code omitted]')
        .replace(OPEN_FENCE_REGEX, '$1[code omitted]');
    for (const re of HTML_BLOCK_REGEXES) result = result.replace(re, '[code omitted]');
    return result;
}

// 사용할 API/모델 결정
function resolveApiAndModel() {
    const currentSource = $('#chat_completion_source').val();
    const apiToUse = settings.apiProvider !== 'default' ? settings.apiProvider : currentSource;

    let modelToUse = settings.apiModel;
    if (modelToUse === CUSTOM_MODEL_VALUE || settings.apiProvider === 'custom') {
        modelToUse = (settings.customModel || '').trim();
        if (!modelToUse && apiToUse === 'custom') {
            modelToUse = oai_settings.custom_model || $('#custom_model_id').val() || '';
        }
        if (!modelToUse) {
            throw new Error('모델 ID를 직접 입력해주세요.');
        }
    } else if (modelToUse === 'default') {
        if (apiToUse === 'custom') {
            modelToUse = oai_settings.custom_model || $('#custom_model_id').val() || null;
        } else {
            const modelSelector = getModelSelectorForApi(apiToUse);
            modelToUse = modelSelector ? $(modelSelector).val() : null;
        }
    }

    return { apiToUse, modelToUse };
}

// 커스텀(OpenAI 호환) 연결 파라미터 구성
function getCustomConnectionParams() {
    const usingOwnCustom = settings.apiProvider === 'custom';
    const url = usingOwnCustom ? settings.customUrl.trim() : oai_settings.custom_url;
    if (!url) {
        throw new Error('커스텀 엔드포인트 URL이 설정되지 않았습니다.');
    }

    const headers = usingOwnCustom
        ? settings.customHeaders || ''
        : substituteParams(oai_settings.custom_include_headers || '');
    if (usingOwnCustom && (savingKey || settings.customApiKey.trim())) {
        throw Error('API 키 저장을 완료한 뒤 다시 시도하세요.');
    }
    const id = linkedKey();
    if (usingOwnCustom && id && !secret_state[SECRET_KEYS.CUSTOM]?.some((item) => item.id === id)) {
        throw Error('저장된 번역기 키를 찾지 못했습니다. 연결 탭에서 다시 입력하세요.');
    }
    return {
        custom_url: url,
        // Never fall back to the main chat's active credential on a different endpoint.
        ...(usingOwnCustom ? { secret_id: id || 'llm-plus-no-key' } : {}),
        custom_include_headers: headers,
        custom_include_body: usingOwnCustom
            ? settings.customBody || ''
            : substituteParams(oai_settings.custom_include_body || ''),
        custom_exclude_body: usingOwnCustom ? '' : substituteParams(oai_settings.custom_exclude_body || ''),
    };
}

function applyProviderSpecificParams(parameters, apiToUse) {
    if (apiToUse === 'vertexai') {
        parameters.vertexai_auth_mode = oai_settings.vertexai_auth_mode || 'express';
        parameters.vertexai_region = settings.vertexai_region || oai_settings.vertexai_region || 'global';

        if (parameters.vertexai_auth_mode === 'express' && oai_settings.vertexai_express_project_id) {
            parameters.vertexai_express_project_id = oai_settings.vertexai_express_project_id;
        }
    }

    if (apiToUse === 'custom') {
        Object.assign(parameters, getCustomConnectionParams());
    }
}

// 커스텀 엔드포인트에서 모델 목록 불러오기
async function fetchCustomModels() {
    const params = getCustomConnectionParams();
    const response = await fetch('/api/backends/chat-completions/status', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ chat_completion_source: 'custom', ...params }),
    });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    const data = await response.json();
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    return list
        .map((m) => (typeof m === 'string' ? m : m?.id))
        .filter(Boolean)
        .sort();
}

const effortOptions = { auto: '자동 (기존 동작)', none: '없음', min: '최소', low: '낮음', medium: '보통', high: '높음' };
function applyReasoning(parameters, provider) {
    const effort = settings.reasoningEffort;
    if (!Object.hasOwn(effortOptions, effort) || effort === 'auto') return;
    if (provider === 'custom') {
        // ST only forwards top-level reasoning_effort for allowlisted custom models.
        const raw = parameters.custom_include_body || '';
        let parsed;
        try {
            parsed = raw.trim() ? yaml.parse(raw) : {};
        } catch {
            throw Error('추가 요청 본문의 YAML 또는 JSON 형식을 확인하세요.');
        }
        const parts = Array.isArray(parsed) ? parsed : [parsed];
        if (parts.some((v) => !v || typeof v !== 'object' || Array.isArray(v)))
            throw Error('추가 요청 본문에는 객체를 입력하세요.');
        parameters.custom_include_body = JSON.stringify({
            ...Object.assign({}, ...parts),
            reasoning_effort: effort === 'min' ? 'minimal' : effort,
        });
    } else {
        parameters.reasoning_effort = provider === 'openrouter' && effort === 'min' ? 'minimal' : effort;
        if (provider === 'deepseek') parameters.include_reasoning = effort !== 'none';
    }
}

function reportTranslation(start, messages, data) {
    if (!panel) return;
    const size = messages.reduce((n, m) => n + m.content.length, 0);
    const reasoning =
        data?.usage?.completion_tokens_details?.reasoning_tokens ?? data?.usageMetadata?.thoughtsTokenCount;
    const details = [
        '최근 번역 ' + ((Date.now() - start) / 1000).toFixed(1) + '초',
        '입력 ' + size.toLocaleString('ko-KR') + '자',
    ];
    if (Number.isFinite(reasoning)) details.push('추론 ' + reasoning.toLocaleString('ko-KR') + '토큰');
    el('timing').textContent = details.join(' · ');
}

async function callLLMAPI(textToTranslate, messageId, signal) {
    const context = getContext();
    const { apiToUse, modelToUse } = resolveApiAndModel();

    const apiKeyMap = {
        openai: SECRET_KEYS.OPENAI,
        claude: SECRET_KEYS.CLAUDE,
        makersuite: SECRET_KEYS.MAKERSUITE,
        cohere: SECRET_KEYS.COHERE,
    };

    if (apiKeyMap[apiToUse] && !secret_state[apiKeyMap[apiToUse]]) {
        throw new Error(`${apiToUse.toUpperCase()} API 키가 설정되지 않았습니다.`);
    }

    const protectedText = protectCodeBlocks(textToTranslate);
    if (protectedText.blocks.length && !protectedText.text.replace(PLACEHOLDER_REGEX, '').trim()) {
        // 코드만 있는 메시지는 번역할 게 없음
        return textToTranslate;
    }
    const markers = [];
    if (messageId >= 0) protectedText.text = protectPanelTags(protectedText.text, markers);
    const messages =
        messageId < 0
            ? [
                  {
                      role: 'system',
                      content: cleanupEmptyContextBlocks(replaceMacros(INPUT_SYSTEM_PROMPT, context)),
                  },
                  {
                      role: 'user',
                      content: replaceMacros(settings.inputTranslatePrompt, context) + '\n\n' + protectedText.text,
                  },
              ]
            : buildContextMessages(context, protectedText.text, messageId);
    if (
        markers.length ||
        protectedText.blocks.length ||
        PANEL_TAG.test(protectedText.text) ||
        panelRules().some((rule) => rule.test(protectedText.text))
    ) {
        messages[0].content +=
            '\nCopy every [[PANEL_n]] and [[CODE_n]] placeholder exactly once without changing its number or order. Keep every custom tag and panel in its original position, including opening and closing names, attributes and bracketed markers. Do not translate tag names or keys. Translate only values and choice text. Keep each numbered choice on one line with its original number and period. Preserve all tags, field names before colons, line breaks, empty fields and delimiters (| / ,) exactly.';
    }
    if (settings.glossary.trim())
        messages[0].content +=
            '\n\n[Terminology reference. Use the target language equivalent.]\n' + settings.glossary;
    const prefill = settings.prefillEnabled && settings.prefillContent;
    if (!modelToUse) throw Error('연결 탭에서 모델 ID를 지정해 주세요.');

    if (settings.prefillEnabled && settings.prefillContent) {
        messages.push({ role: 'assistant', content: settings.prefillContent });
    }

    const parameters = /** @type {Record<string, any>} */ ({
        model: modelToUse,
        messages,
        temperature: settings.temperature,
        stream: false,
        chat_completion_source: apiToUse,
    });

    if (settings.maxTokens > 0) {
        parameters.max_tokens = settings.maxTokens;
    }

    applyProviderSpecificParams(parameters, apiToUse);
    applyReasoning(parameters, apiToUse);
    const started = Date.now();

    try {
        const response = await fetch('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
            signal,
            body: JSON.stringify(parameters),
        });

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throw new Error(errorData.error?.message || `HTTP ${response.status}`);
        }

        const data = await response.json();
        let result = extractTranslationResult(data, apiToUse);
        reportTranslation(started, messages, data);
        if (prefill && result.startsWith(prefill)) {
            result = result.substring(prefill.length).trim();
        }
        if (!result.trim()) throw Error('빈 번역 응답입니다.');
        return restoreCodeBlocks(restorePanelTags(result, markers), protectedText.blocks);
    } catch (error) {
        throw error;
    }
}

function extractTranslationResult(data, provider) {
    let result;

    if (data.choices?.[0]?.message?.content) {
        result = data.choices[0].message.content;
    } else if (data.content?.[0]?.text) {
        result = data.content[0].text;
    } else if (data.candidates?.[0]?.content) {
        result =
            data.candidates[0].content.parts
                ?.filter((p) => !p.thought)
                .map((p) => p.text)
                .join('') ?? data.candidates[0].content;
    } else if (typeof data === 'string') {
        result = data;
    }

    if (typeof result !== 'string' || !result.trim()) {
        throw new Error('번역 응답이 비어있습니다.');
    }

    return result.trim();
}

function getModelSelectorForApi(api) {
    const selectors = {
        openai: '#model_openai_select',
        claude: '#model_claude_select',
        openrouter: '#model_openrouter_select',
        makersuite: '#model_google_select',
        vertexai: '#model_vertexai_select',
        cohere: '#model_cohere_select',
        deepseek: '#model_deepseek_select',
        groq: '#model_groq_select',
    };
    return selectors[api] || null;
}
// Character regexes match the source labels before rendering a status panel.
// Keep the model response untouched for editing. Only adapt the display copy.
// Discover paired custom tags and blocks claimed by enabled display regexes.
const PANEL_TAG = /(?:<|\[)[\p{L}_][\p{L}\p{N}_.:-]*(?:\s[^<>\]\n]*)?[>\]]/u;
const HTML_TAG =
    /^(?:html|head|body|script|style|pre|code|div|span|p|i|em|strong|b|u|s|a|font|small|section|table|tr|td|th|ul|ol|li|h[1-6]|details|summary|blockquote|center|button|textarea|svg|think|thinking|autopic)$/i;
const IMAGE_MARKUP = /<img\b[^>]*>|<span\b[^>]*data-autopic-slot[^>]*>[^<]*<\/span>/gi;

function panelRules() {
    if (typeof getRegexScripts !== 'function' || extension_settings.disabledExtensions?.includes('regex'))
        return [];
    return getRegexScripts({ allowedOnly: true })
        .filter(
            (r) =>
                !r.disabled &&
                r.markdownOnly &&
                r.placement?.includes(2) &&
                r.replaceString &&
                /<[\w!]|~{3}|\x60{3}/.test(r.replaceString) &&
                r.findRegex &&
                !r.findRegex.includes('{{'),
        )
        .map((r) => {
            try {
                const regex = RegexProvider.instance.get(r.findRegex);
                return regex && new RegExp(regex.source, regex.flags.replace(/[gy]/g, '') + 'g');
            } catch {
                return null;
            }
        })
        .filter(Boolean);
}

function panelBlocks(text, rules = []) {
    const fences = [...text.matchAll(FENCE_REGEX)];
    const list = [];
    const add = (match, kind, open = '', close = '', content = match[0], rule = null) => {
        const index = match.index,
            raw = match[0];
        if (!raw || fences.some((f) => index < f.index + f[0].length && index + raw.length > f.index)) return;
        list.push({ raw, index, kind, open, close, content, rule });
    };
    // Match only paired non-HTML tags. Normal formatting and code remain in the prose.
    const pairs = [
        /(<([\p{L}_][\p{L}\p{N}_.:-]*)(?:\s[^<>\n]*)?>)([\s\S]*?)(<\/\2\s*>)/giu,
        /(\[([\p{L}_][\p{L}\p{N}_.:-]*)(?:[ =][^\]\n]*)?\])([\s\S]*?)(\[\/\2\])/giu,
    ];
    for (const re of pairs) {
        for (const m of text.matchAll(re)) {
            if (!HTML_TAG.test(m[2])) add(m, m[2].toUpperCase(), m[1], m[4], m[3]);
            else if (m[2].toLowerCase() === 'span' && /data-autopic-slot/i.test(m[1])) add(m, '#image');
        }
    }
    for (const m of text.matchAll(IMAGE_MARKUP)) add(m, '#image');
    for (const [i, rule] of rules.entries()) {
        for (const m of text.matchAll(rule)) {
            if (!m[0] || !/[\n<\[\{【]/.test(m[0])) continue;
            const pair = list.find((p) => p.index === m.index && p.raw === m[0]);
            if (pair) pair.rule = rule;
            else add(m, '#rule' + i, '', '', m[0], rule);
        }
    }
    let end = 0;
    return list
        .sort((a, b) => a.index - b.index || b.raw.length - a.raw.length)
        .filter((p) => {
            if (p.index < end) return false;
            end = p.index + p.raw.length;
            return true;
        });
}

function protectPanelTags(text, markers) {
    if (/\[\[PANEL_\d+\]\]/i.test(text)) return text;
    const token = (value) => '[[PANEL_' + (markers.push(value) - 1) + ']]';
    let result = '',
        offset = 0;
    for (const p of panelBlocks(text, panelRules())) {
        if (p.kind === '#image') continue;
        // A display rule can use arbitrary delimiters instead of XML-like tags.
        if (!p.open && p.rule) {
            const re = new RegExp(p.rule.source, p.rule.flags.replace('g', '').replace('d', '') + 'd');
            const match = re.exec(p.raw);
            const captures = match?.indices.slice(1).filter((pair) => pair && pair[0] < pair[1]) || [];
            if (!captures.length) continue;
            let cursor = 0,
                inner = '';
            for (const [start, end] of captures) {
                if (start < cursor || end > p.raw.length) continue;
                if (start > cursor) inner += token(p.raw.slice(cursor, start));
                inner += p.raw.slice(start, end);
                cursor = end;
            }
            if (cursor < p.raw.length) inner += token(p.raw.slice(cursor));
            result += text.slice(offset, p.index) + inner;
            offset = p.index + p.raw.length;
            continue;
        }
        if (!p.open) continue;
        result += text.slice(offset, p.index) + token(p.open) + p.content + token(p.close);
        offset = p.index + p.raw.length;
    }
    return result + text.slice(offset);
}

function restorePanelTags(text, markers) {
    if (!markers.length) return text;
    let next = 0;
    const result = text.replace(/\[\[\s*PANEL[_\s-]?(\d+)\s*\]\]/gi, (_, i) => {
        if (+i !== next || next >= markers.length)
            throw Error('상태창 표시 순서가 바뀌었습니다. 다시 번역해 주세요.');
        return markers[next++];
    });
    if (next !== markers.length) throw Error('번역에서 상태창 표시가 누락되었습니다. 다시 번역해 주세요.');
    return result;
}

function genericPanel(source, target) {
    if (source.kind === '#image') return source.raw;
    const wrap = (value) => source.open + value + source.close;
    const candidate = wrap(target.content);
    // Preserve keys and separators of line-oriented, pipe-separated and nested panels.
    const split = (value) => value.split(/(\r?\n|[|｜])/);
    const before = split(source.content),
        after = split(target.content);
    const field = /^(\s*[^:：=\n<>]{1,80}[:：=])([\s\S]*)$/;
    let output = candidate;
    if (before.length === after.length) {
        output = wrap(
            before
                .map((part, i) => {
                    if (i % 2) return part;
                    const a = part.match(field),
                        b = after[i].match(field);
                    if (a && b) return a[1] + b[2];
                    if (a && !b && source.rule) return part;
                    return after[i];
                })
                .join(''),
        );
    }
    if (!source.rule) return output;
    const check = new RegExp(source.rule.source, source.rule.flags.replace('g', ''));
    return check.test(output) ? output : check.test(candidate) ? candidate : source.raw;
}

function choices(block) {
    return block.content
        .trim()
        .split(/\r?\n\s*(?=\d+[.．、)）])/)
        .map((line) => line.trim().match(/^(\d+)[.．、)）]\s*([\s\S]+)$/));
}

const normalizeChoice = (text) => text.replace(/\s+/g, ' ').trim();

function choicePair(m, label, buttonNumber = '') {
    const e = m?.extra;
    if (!settings.enabled || e?.bw_hidden || !e?.display_text || !translated(m)) return;
    const rules = panelRules();
    const clicked = normalizeChoice(label);
    const originalBlocks = panelBlocks(e.bw_original, rules);
    const matches = [];
    let offset = 0;
    for (const block of panelBlocks(e.bw_translation, rules)) {
        const source = originalBlocks.find((p) => p.index >= offset && p.kind === block.kind);
        if (!source) continue;
        offset = source.index + source.raw.length;
        const before = choices(source),
            after = choices(block);
        if (before.length < 2 || before.length !== after.length || !before.every(Boolean) || !after.every(Boolean))
            continue;
        for (const [, number, text] of after) {
            const value = normalizeChoice(text);
            if (buttonNumber && number !== buttonNumber) continue;
            const prefix = new RegExp('^' + number + '[.．、)）]?\\s*');
            if (clicked !== value && clicked.replace(prefix, '') !== value) continue;
            const row = before.find((item) => item[1] === number);
            if (row) matches.push({ value, original: row[2].trim() });
        }
    }
    return matches.length === 1 ? matches[0] : undefined;
}

// Let the card handle its click. Only substitute the exact text it writes via /setinput.
let pendingChoice;
function trackChoice(event, row) {
    pendingChoice = undefined;
    const button = event.target?.closest?.('button,[role="button"],.choice,.option,[data-choice]');
    if (!row || !button || button.closest('.lt-tools')) return;
    const id = Number(row.getAttribute('mesid'));
    const number = button.querySelector('.no,.choice-number')?.textContent.trim().match(/^\d+$/)?.[0];
    const label = button.querySelector('.tx,.choice-text')?.textContent || button.innerText || button.textContent;
    const match = choicePair(getContext().chat[id], label, number);
    if (match) {
        const valid = ticket(id);
        const extra = getContext().chat[id].extra;
        const translation = extra.bw_translation;
        pendingChoice = {
            ...match,
            valid: () => valid() && !extra.bw_hidden && extra.bw_translation === translation,
            expires: Date.now() + 1500,
        };
    }
}
function onChoiceInput(event) {
    const active = pendingChoice;
    if (!active || event.target.id !== 'send_textarea') return;
    pendingChoice = undefined;
    if (event.isTrusted || !settings.enabled || active.expires < Date.now() || !active.valid()) return;
    if (normalizeChoice(event.target.value) === active.value) event.target.value = active.original;
}
function bindChoices() {
    const attached = new WeakSet();
    function attach(frame) {
        const doc = frame?.contentDocument;
        if (!doc || attached.has(doc)) return;
        attached.add(doc);
        doc.addEventListener('click', (event) => trackChoice(event, frame.closest('#chat .mes[mesid]')), true);
    }
    eventSource.on('message_iframe_render_ended', (id) => attach(document.getElementById(id)));
    const chat = document.querySelector('#chat');
    chat.querySelectorAll('iframe').forEach(attach);
    chat.addEventListener(
        'load',
        (e) => {
            if (e.target.tagName === 'IFRAME') attach(e.target);
        },
        true,
    );
    chat.addEventListener('click', (e) => trackChoice(e, e.target.closest('.mes[mesid]')), true);
    document.addEventListener('input', onChoiceInput, true);
}

function panelDisplay(source, target) {
    const wrap = (content) => source.open + '\n' + content + '\n' + source.close;
    if (/^\s*1[.．、)）]\s*.+\r?\n\s*2[.．、)）]/.test(source.content)) {
        const before = choices(source),
            after = choices(target);
        if (!before.every(Boolean)) return target.raw;
        if (before.length !== after.length || !after.every(Boolean)) return source.raw;
        const items = before.map(([_, number]) => {
            const found = after.find((row) => row[1] === number);
            return found && number + '. ' + found[2].replace(/\s*\r?\n\s*/g, ' ');
        });
        return items.every(Boolean) ? wrap(items.join('\n')) : source.raw;
    }
    const lines = source.content.trim().split(/\r?\n/);
    if (
        lines.length < 2 ||
        lines.some((line) => /[|｜]\s*[^:：|]+[:：]/.test(line)) ||
        !lines.every((line) => /^[^:：\n]+[:：]/.test(line))
    )
        return genericPanel(source, target);
    return statusDisplay(source, target);
}

function statusDisplay(source, target) {
    const rows = (block) =>
        block.content
            .split(/\r?\n/)
            .filter((line) => line.trim())
            .map((line) => line.match(/^([^:：]+)[:：](.*)$/));
    const fields = rows(source);
    const values = rows(target);
    if (!fields.length || fields.some((row) => !row)) return target.raw;
    // A missing field could shift every value into the wrong slot.
    if (fields.length !== values.length || values.some((row) => !row)) return source.raw;
    const lines = fields.map(([_, label, originalValue], i) => {
        const value = values[i][2].replaceAll('｜', '|').replaceAll('／', '/');
        const structurallyValid = ['|', '/'].every(
            (sep) => value.split(sep).length === originalValue.split(sep).length,
        );
        return label + ':' + (structurallyValid ? value : originalValue);
    });
    return (
        source.open +
        source.content.replace(/^[^\r\n]+/gm, (row) => (row.trim() ? lines.shift() : row)) +
        source.close
    );
}

function formatTranslation(original, translation, legacy = false) {
    const rules = panelRules();
    if (!rules.length && !PANEL_TAG.test(original)) return formatBody(original, translation);
    const sources = panelBlocks(original, rules).filter((p) => !legacy || p.kind === 'STAT');
    const targets = panelBlocks(translation, rules).filter((p) => !legacy || p.kind === 'STAT');
    if (!sources.length || !targets.length) return formatBody(original, translation);
    const parts = [];
    let a = 0,
        b = 0;
    function body(endA, endB) {
        const translatedPart = translation.slice(b, endB);
        if (translatedPart.trim()) parts.push(formatBody(original.slice(a, endA).trim(), translatedPart.trim()));
    }
    for (const target of targets) {
        const source = sources.find((p) => p.index >= a && p.kind === target.kind);
        if (!source) continue;
        body(source.index, target.index);
        parts.push(panelDisplay(source, target));
        a = source.index + source.raw.length;
        b = target.index + target.raw.length;
    }
    body(original.length, translation.length);
    return parts.join('\n\n');
}

function formatBody(original, translation) {
    switch (settings.displayMode) {
        case 'replace':
            return translation;
        case 'both': {
            // 코드블록은 HTML 박스 밖에 원본 그대로 두어야 JS-Slash-Runner 등이 정상 렌더링함
            const segments = splitCodeSegments(translation);
            const hasCode = segments.some((seg) => seg.type === 'code');
            const textOnly = segments
                .filter((seg) => seg.type === 'text')
                .map((seg) => seg.content.trim())
                .join('\n\n');
            const originalText = hasCode ? stripCodeForContext(original) : original;
            const box = textOnly.trim()
                ? `<div class="bw-translation-block">
                <div class="bw-translation-header">
                    <i class="fa-solid fa-language"></i> 번역
                </div>
                <div class="bw-translation-text">${escapeHtml(textOnly)}</div>
                <div class="bw-original-text">
                    <i class="fa-solid fa-file-lines"></i> 원문: ${escapeHtml(originalText)}
                </div>
            </div>`
                : '';
            if (!hasCode) return box;
            const codes = segments.filter((seg) => seg.type === 'code').map((seg) => seg.content);
            return [box, ...codes].filter(Boolean).join('\n\n');
        }
        case 'folded':
            return formatFoldedTranslation(original, translation);
        default:
            return translation;
    }
}

function formatFoldedTranslation(original, translation) {
    const transSegments = splitCodeSegments(translation);
    if (transSegments.some((seg) => seg.type === 'code')) {
        // 코드블록은 접지 않고 원본 그대로, 텍스트 구간만 원문과 짝지어 접기
        const origTexts = splitCodeSegments(original)
            .filter((seg) => seg.type === 'text')
            .map((seg) => seg.content);
        let textIdx = 0;
        return transSegments
            .map((seg) => {
                if (seg.type === 'code') return `\n\n${seg.content.trim()}\n\n`;
                const orig = origTexts[textIdx++] ?? '';
                return formatFoldedPlain(orig, seg.content);
            })
            .join('');
    }
    return formatFoldedPlain(original, translation);
}

function formatFoldedPlain(original, translation) {
    const normalizeText = (text) => String(text ?? '').replace(/<br\s*\/?>/gi, '\n');

    const origParas = normalizeText(original)
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
    const transParas = normalizeText(translation)
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0);

    if (origParas.length !== transParas.length || origParas.length === 0) {
        const transHtml = normalizeText(translation).replace(/\n/g, '<br>');
        const origHtml = normalizeText(original).replace(/\n/g, '<br>');
        return (
            '<details class="bw-fold-details" style="margin-bottom:1em;">' +
            '<summary class="bw-fold-summary" style="list-style:none;">' +
            '<span class="bw-fold-trans">' +
            transHtml +
            '</span>' +
            '</summary>' +
            '<span class="bw-fold-orig">' +
            origHtml +
            '</span>' +
            '</details>'
        );
    }

    const parts = [];
    for (let i = 0; i < transParas.length; i++) {
        const transLine = transParas[i].replace(/\n/g, '<br>');
        const origLine = origParas[i].replace(/\n/g, '<br>');

        parts.push(
            '<details class="bw-fold-details" style="margin-bottom:1em;">' +
                '<summary class="bw-fold-summary" style="list-style:none;">' +
                '<span class="bw-fold-trans">' +
                transLine +
                '</span>' +
                '</summary>' +
                '<span class="bw-fold-orig">' +
                origLine +
                '</span>' +
                '</details>',
        );
    }

    return parts.join('');
}

const defaults = getDefaultSettings();
const settings = { ...defaults };
const presets = {};
const voices = Object.create(null);
const jobs = new Map();
let batch,
    undo,
    panel,
    revision = 0;
const field = (k) => panel.querySelector('[data-field="' + k + '"]');
const el = (id) => panel.querySelector('#lt-' + id);
const chatId = () => getContext().getCurrentChatId();
const notify = (msg, type = 'info') => toastr[type](escapeHtml(String(msg)), 'LLM 번역기 Plus');

function legacy() {
    const old = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const saved = JSON.parse(localStorage.getItem(PRESETS_KEY) || '{}');
    return parseBackup({ settings: old, presets: saved }, defaults);
}

// The account keeps only an endpoint-bound reference. Portable backups never include it.
let connection = { url: '', secretId: '' };
let savingKey = null;
function linkedKey() {
    return settings.customUrl.trim() === connection.url ? connection.secretId : '';
}
function loadConnection(saved) {
    const { url, secretId } = saved?.connection ?? {};
    if (typeof url !== 'string') return;
    connection = { url: url.trim(), secretId: typeof secretId === 'string' ? secretId : '' };
    settings.customUrl = connection.url;
}
function keyStatus() {
    const id = linkedKey();
    const input = field('customApiKey');
    input.placeholder = savingKey ? '저장 중…' : id ? '••••••••  저장됨 · 교체하려면 입력' : 'API 키 입력 (선택)';
    input.disabled = Boolean(savingKey);
    field('customUrl').disabled = Boolean(savingKey);
    el('unlink').hidden = !id;
    el('unlink').disabled = Boolean(savingKey);
}
async function secretRequest(action, fields = {}) {
    const r = await fetch('/api/secrets/' + action, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ key: SECRET_KEYS.CUSTOM, ...fields }),
    });
    if (!r.ok) throw Error('실리태번 키 저장소 요청 실패 (' + r.status + ')');
    return action === 'rotate' ? null : r.json();
}
async function storeKey(value) {
    const state = await secretRequest('read');
    if (!Object.hasOwn(state, SECRET_KEYS.CUSTOM)) throw Error('기존 채팅 키 상태를 확인할 수 없습니다.');
    const records = state[SECRET_KEYS.CUSTOM] || [];
    const previous = records.find((item) => item.active);
    // ST activates a new secret on write. Keep a keyless main connection keyless too.
    const { id } = await secretRequest('write', { value, label: 'LLM 번역기 Plus' });
    if (!id) throw Error('키 저장에 실패했습니다.');
    try {
        if (previous) await secretRequest('rotate', { id: previous.id });
        else await secretRequest('write', { value: '', label: '기본 연결 (키 없음)' });
    } catch {
        throw Error('기본 채팅 키 복원에 실패했습니다. 실리태번 연결에서 활성 키를 확인하세요.');
    } finally {
        await readSecretState();
    }
    return id;
}
async function commitKey() {
    if (savingKey) return savingKey;
    const value = settings.customApiKey.trim();
    const url = settings.customUrl.trim();
    if (!value || !url || !field('customUrl').checkValidity()) return;
    if (!/^https?:\/\//i.test(url)) return notify('http 또는 https 주소를 입력하세요.', 'warning');
    savingKey = storeKey(value);
    keyStatus();
    try {
        const id = await savingKey;
        if (settings.customUrl.trim() === url) {
            connection = { url, secretId: id };
            settings.customApiKey = '';
            field('customApiKey').value = '';
            await save(true);
        }
    } catch (e) {
        notify(e.message, 'error');
    } finally {
        savingKey = null;
        keyStatus();
    }
}

function save(immediate = false) {
    extension_settings[key] = {
        ...portable(settings, presets, voices),
        connection: { url: settings.customUrl.trim(), secretId: linkedKey() },
    };
    el('status').textContent = '저장 대기 중…';
    if (immediate) return persistAccount();
    saveSettingsDebounced();
}

function stopAll() {
    revision++;
    pendingImages.clear();
    pendingChoice = undefined;
    if (batch) batch.cancelled = true;
    for (const job of jobs.values()) job.abort();
    undo = undefined;
    drawInput();
}

function ticket(id) {
    const m = getContext().chat[id];
    const cid = chatId(),
        version = revision,
        text = m?.mes,
        swipe = m?.swipe_id;
    return () =>
        revision === version &&
        chatId() === cid &&
        getContext().chat[id] === m &&
        m?.mes === text &&
        m?.swipe_id === swipe;
}

function original(m) {
    return substituteParams(m.mes, getContext().name1, m.name);
}
function translated(m) {
    return Boolean(m?.extra?.bw_translation && m.extra.bw_original === original(m));
}
function display(id) {
    const m = getContext().chat[id];
    const e = m.extra;
    if (e.bw_translation && !e.bw_hidden) e.display_text = formatTranslation(e.bw_original, e.bw_translation);
    else if (e.bw_previous != null) e.display_text = e.bw_previous;
    else delete e.display_text;
    updateMessageBlock(id, m);
    // Rebuild Tavern Helper frames without faking a message edit or triggering auto-translation.
    if (document.querySelector('#chat .mes[mesid="' + id + '"]')) {
        void eventSource.emit('TH_REQUEST_RENDER_MESSAGE', id);
        if (m.mes?.includes('data-autopic-slot')) {
            void eventSource.emit('EXTENSION_LLM_TRANSLATE_UI_UPDATED', { messageId: id });
        }
    }
    draw(id);
}
function clearMessage(id) {
    const e = getContext().chat[id].extra;
    delete e.bw_translation;
    delete e.bw_original;
    delete e.bw_hidden;
    display(id);
    delete e.bw_previous;
}
async function translateMessage(id, force = false, quiet = false) {
    id = Number(id);
    const m = getContext().chat[id];
    if (!settings.enabled || !m?.mes?.trim() || m.is_system || jobs.has(id) || (!force && translated(m)))
        return 'skip';
    const valid = ticket(id);
    const job = new AbortController();
    jobs.set(id, job);
    draw(id);
    try {
        const text = original(m);
        const result = await callLLMAPI(text, id, job.signal);
        if (!valid() || job.signal.aborted || text !== original(m)) return 'skip';
        m.extra ??= {};
        if (!m.extra.bw_translation) m.extra.bw_previous = m.extra.display_text ?? null;
        Object.assign(m.extra, { bw_original: text, bw_translation: result, bw_hidden: false });
        display(id);
        await getContext().saveChat();
        if (!quiet) playTranslationCompleteSound();
        return 'ok';
    } catch (err) {
        if (job.signal.aborted) return 'skip';
        if (!quiet) notify(err.message, 'error');
        else el('reason').textContent = err.message;
        return 'fail';
    } finally {
        if (jobs.get(id) === job) jobs.delete(id);
        draw(id);
    }
}

function icon(parent, symbol, label, action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.className = 'lt-icon fa-solid fa-' + symbol;
    b.onclick = (e) => {
        e.stopPropagation();
        Promise.resolve()
            .then(action)
            .catch((err) => notify(err.message, 'error'));
    };
    parent.append(b);
    return b;
}
function repairStatus(id, m) {
    const e = m?.extra;
    if (!settings.enabled || !e?.bw_translation || e.bw_hidden || !/(?:[<\[【{]|\n)/.test(e.bw_original)) return;
    if (!translated(m) || !e.display_text) return;
    const fixed = formatTranslation(e.bw_original, e.bw_translation);
    if (fixed === e.display_text) return;
    if (
        e.display_text === e.bw_translation ||
        e.display_text === formatBody(e.bw_original, e.bw_translation) ||
        e.display_text === formatTranslation(e.bw_original, e.bw_translation, true)
    ) {
        display(id);
    }
}

function draw(id) {
    const row = document.querySelector('#chat .mes[mesid="' + id + '"]');
    const bar = row?.querySelector('.mes_buttons');
    if (!bar) return;
    bar.querySelector('.lt-tools')?.remove();
    const m = getContext().chat[id];
    if (!settings.enabled || !settings.showTranslateBtn || !m || m.is_system) return;
    const tools = document.createElement('span');
    tools.className = 'lt-tools';
    bar.prepend(tools);
    const valid = ticket(id);
    if (jobs.has(id)) {
        icon(tools, 'stop', '번역 중지', () => jobs.get(id)?.abort());
        return;
    }
    const done = translated(m);
    icon(tools, done ? 'rotate-right' : 'language', done ? '다시 번역' : '번역', () => translateMessage(id, true));
    if (!done) return;
    const e = m.extra;
    icon(tools, e.bw_hidden ? 'language' : 'book-open', e.bw_hidden ? '번역 보기' : '원문 보기', async () => {
        e.bw_hidden = !e.bw_hidden;
        display(id);
        await getContext().saveChat();
    });
    icon(tools, 'pen', '번역 수정', async () => {
        const text = await callGenericPopup('번역 수정', POPUP_TYPE.INPUT, e.bw_translation, {
            rows: 12,
            wide: true,
        });
        if (!valid() || !text?.trim?.() || jobs.has(id)) return;
        e.bw_translation = text;
        e.bw_hidden = false;
        display(id);
        await getContext().saveChat();
    });
    icon(tools, 'trash-can', '번역 삭제', async () => {
        if (
            (await callGenericPopup('이 메시지의 번역을 삭제할까요?', POPUP_TYPE.CONFIRM)) &&
            valid() &&
            !jobs.has(id)
        ) {
            clearMessage(id);
            await getContext().saveChat();
        }
    });
}
function onRow(id) {
    observeImages(id);
    repairStatus(id, getContext().chat[id]);
    draw(id);
}

function refresh() {
    document.querySelectorAll('#chat .mes[mesid]').forEach((row) => onRow(Number(row.getAttribute('mesid'))));
    drawInput();
}
function drawInput() {
    document.querySelector('#lt-input')?.remove();
    const send = document.querySelector('#send_but');
    if (!send || !settings.enabled || !settings.showInputBtn) return;
    const group = document.createElement('span');
    group.id = 'lt-input';
    send.before(group);
    const box = $('#send_textarea');
    if (jobs.has('input')) {
        icon(group, 'stop', '입력 번역 중지', () => jobs.get('input')?.abort());
        return;
    }
    icon(group, 'language', '입력 번역', async () => {
        const text = box.val(),
            cid = chatId();
        if (!text.trim()) return notify('번역할 내용을 입력하세요.');
        const job = new AbortController();
        jobs.set('input', job);
        drawInput();
        try {
            const result = await callLLMAPI(text, -1, job.signal);
            if (job.signal.aborted || cid !== chatId()) return;
            if (box.val() !== text) return notify('입력 내용이 바뀌어 번역을 적용하지 않았어요.');
            box.val(result).trigger('input');
            undo = { text, result };
        } catch (err) {
            if (!job.signal.aborted) notify(err.message, 'error');
        } finally {
            jobs.delete('input');
            drawInput();
        }
    });
    if (undo && box.val() === undo.result)
        icon(group, 'rotate-left', '입력 원문 복원', () => {
            if (undo && box.val() === undo.result) box.val(undo.text).trigger('input');
            undo = undefined;
            drawInput();
        });
}

async function runBatch(clear = false) {
    if (batch || jobs.size) return notify('진행 중인 번역이 끝난 뒤 실행하세요.');
    const version = revision;
    const rows = getContext()
        .chat.map((m, id) => ({ m, id, valid: ticket(id) }))
        .filter(({ m }) =>
            clear
                ? m.extra?.bw_translation
                : !m.is_system && m.mes?.trim() && !translated(m) && (!el('ai').checked || !m.is_user),
        );
    if (!rows.length) return notify('대상 메시지가 없습니다.');
    if (!clear && !settings.enabled) return notify('번역기를 켜 주세요.');
    if (
        !(await callGenericPopup(
            rows.length +
                '개 메시지의 ' +
                (clear ? '번역을 삭제할까요?' : '번역을 요청할까요? API 비용이 발생할 수 있습니다.'),
            POPUP_TYPE.CONFIRM,
        )) ||
        revision !== version
    )
        return;
    if (clear) {
        rows.forEach(({ valid, id }) => {
            if (valid()) clearMessage(id);
        });
        await getContext().saveChat();
        return notify('번역을 삭제했습니다.');
    }
    const state = (batch = { cancelled: false });
    const counts = { ok: 0, fail: 0, skip: 0 };
    el('reason').textContent = '';
    el('stop').hidden = false;
    try {
        for (const { valid, id } of rows) {
            if (state.cancelled) break;
            el('progress').textContent =
                counts.ok + counts.fail + counts.skip + 1 + ' / ' + rows.length + ' 번역 중';
            counts[valid() ? await translateMessage(id, false, true) : 'skip']++;
            if (counts.fail >= 3 && !counts.ok) {
                state.cancelled = true;
                break;
            }
        }
    } finally {
        batch = null;
        el('stop').hidden = true;
        el('progress').textContent =
            (state.cancelled ? '중지 · ' : '') +
            '성공 ' +
            counts.ok +
            ' · 실패 ' +
            counts.fail +
            ' · 건너뜀 ' +
            counts.skip;
    }
}

const providers = {
    default: '실리태번 연결 사용',
    vertexai: 'Vertex AI',
    makersuite: 'Google AI Studio',
    openai: 'OpenAI',
    claude: 'Claude',
    openrouter: 'OpenRouter',
    cohere: 'Cohere',
    deepseek: 'DeepSeek',
    groq: 'Groq',
    custom: 'OpenAI 호환',
};
function control(k, title, type = 'text', attrs = '') {
    const bind = ' data-field="' + k + '" class="text_pole" ' + attrs;
    if (typeof defaults[k] === 'boolean')
        return (
            '<label class="lt-switch">' +
            title +
            '<input type="checkbox" data-field="' +
            k +
            '"><span aria-hidden="true"></span></label>'
        );
    let input = '<input type="' + type + '"' + bind + '>';
    if (type === 'area') input = '<textarea rows="4"' + bind + '></textarea>';
    if (typeof type === 'object')
        input =
            '<select' +
            bind +
            '>' +
            Object.entries(type)
                .map(([v, n]) => '<option value="' + v + '">' + n + '</option>')
                .join('') +
            '</select>';
    return '<label>' + title + input + '</label>';
}
function mount() {
    panel = document.createElement('div');
    panel.id = 'lt-panel';
    const c = control;
    panel.innerHTML = `
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header"><b><i class="fa-solid fa-language"></i> LLM 번역기 Plus <small>2.1.1</small></b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
      <div class="inline-drawer-content">
        <div class="lt-body">
          <div class="lt-head">${c('enabled', '번역기 사용')}<small id="lt-status">실리태번 계정에 자동 저장</small></div>
          <div id="lt-summary"></div><small id="lt-timing" aria-live="polite"></small>
          <nav>${['일반', '연결', '프롬프트', '관리'].map((title, i) => '<button type="button" data-page="' + i + '">' + title + '</button>').join('')}</nav>
          <section>
            <h4>채팅 화면</h4>
            ${c('displayMode', '번역 표시', { replace: '번역만 보기', both: '번역과 원문 함께 보기', folded: '문단을 눌러 원문 펼치기' })}
            ${c('showTranslateBtn', '메시지에 번역 버튼 표시')}${c('showInputBtn', '입력 번역과 되돌리기 버튼')}
            <h4>자동 번역</h4>
            ${c('autoTranslate', '일반 AI 답변')}${c('autoTranslateUser', '내가 보낸 메시지')}${c('autoTranslateAfterImageGen', 'AutoPic 그림 저장 후 답변 번역')}
            ${c('playSoundOnComplete', '다른 창 사용 중 완료음')}
            <h4>문맥 및 서식</h4>
            ${c('compactContext', '문맥 줄이기')}
            <small>켜면 캐릭터 설명과 페르소나를 생략하고 이전 대화는 최대 2개, 총 1,500자까지 사용합니다. 말투와 용어집은 유지합니다.</small>
            ${c('protectCode', '코드 블록 보호')}${c('includePersona', '페르소나 포함')}${c('includeCharDescription', '캐릭터 설명과 성격 포함')}${c('includeChatHistory', '이전 대화 포함')}
            ${c('historyCount', '이전 메시지 수', 'number', 'min="0" max="200"')}
          </section>
          <section hidden>
            <h4>번역 전용 연결</h4>
            ${c('apiProvider', '서비스', providers)}
            ${c('vertexai_region', 'Vertex AI 리전')}
            ${c('apiModel', '모델 ID', 'text', 'list="lt-models" placeholder="실리태번 모델 사용"')}
            <datalist id="lt-models"></datalist>
            <div id="lt-custom">
              <small>주소는 계정에, API 키는 실리태번 키 저장소에 자동 저장됩니다. 추가 헤더와 본문은 이 탭에서만 사용합니다.</small>
              ${c('customUrl', '엔드포인트 URL', 'url')}${c('customApiKey', 'API 키', 'password', 'autocomplete="off"')}
              <button id="lt-unlink" hidden>저장된 키 연결 해제</button> <button id="lt-fetch">모델 목록 가져오기</button>
              ${c('customHeaders', '추가 헤더', 'area')}${c('customBody', '추가 요청 본문', 'area')}
            </div>
            <h4>생성 옵션</h4>
            ${c('reasoningEffort', '번역 추론 강도', effortOptions)}
            <small>자동은 강도를 지정하지 않습니다. 없음은 추론 끄기(none)를 요청합니다. 지원하지 않는 모델이나 프록시는 무시하거나 오류를 반환할 수 있습니다.</small>
            ${c('temperature', '온도', 'number', 'min="0" max="2" step="0.01"')}${c('maxTokens', '최대 출력 토큰 · 0은 자동', 'number', 'min="0"')}
          </section>
          <section hidden>
            <h4>언어 및 프리셋</h4>
            <select aria-label="번역 프리셋" id="lt-presets" class="text_pole"></select>
            <div class="lt-actions"><button id="lt-new">＋ 새 프리셋</button><button id="lt-copy">다른 이름으로 저장</button><button id="lt-delete">삭제</button></div>
            <small>선택하면 바로 적용됩니다. 직접 만든 프리셋은 수정 시 자동 저장됩니다.</small>
            <button id="lt-share">현재 프롬프트 내보내기</button>
            <h4>캐릭터 말투</h4>
            <small id="lt-voice-name"></small>
            <textarea aria-label="캐릭터 말투" id="lt-voice" class="text_pole" rows="4" placeholder="예) 임현은 상대를 선배님이라 부르고, 짧고 담담한 존댓말을 쓴다."></textarea>
            <small>카드별로 저장됩니다. 여러 인물이 나오면 이름별로 한 줄씩 적어 주세요. 그룹 채팅은 그룹별로 저장합니다.</small>
            <h4>공통 용어집</h4>
            ${c('glossary', '이름이나 고유명사를 한 줄씩 입력하세요.', 'area', 'placeholder="Evelyn = 에블린"')}
            <h4>번역 지시문</h4>
            <small>{{char}} · {{user}} · {{persona}} · {{char_description}} · {{char_personality}} · {{chat_history}}</small>
            ${c('systemPrompt', '시스템 프롬프트', 'area')}${c('translatePrompt', '메시지 번역', 'area')}${c('inputTranslatePrompt', '입력창 번역', 'area')}
            ${c('prefillEnabled', '프리필 사용')}${c('prefillContent', '프리필 내용', 'area')}
          </section>
          <section hidden>
            <h4>현재 채팅</h4>
            <label class="lt-switch">일괄 번역 시 AI 답변만<input type="checkbox" id="lt-ai" checked><span aria-hidden="true"></span></label>
            <div class="lt-actions"><button id="lt-run">미번역분 번역</button><button id="lt-stop" hidden>중지</button><button id="lt-clear">모든 번역 삭제</button></div>
            <output id="lt-progress" aria-live="polite"></output><small id="lt-reason"></small>
            <h4>설정과 프리셋</h4>
            <small>백업에는 모든 캐릭터의 말투, 용어집과 프롬프트가 포함됩니다. 커스텀 주소, 키, 헤더, 요청 본문은 제외됩니다.</small>
            <div class="lt-actions"><button id="lt-export">백업 저장</button><button id="lt-import">JSON 가져오기</button></div>
            <input id="lt-file" type="file" accept=".json" hidden>
            <h4>이전 버전에서 이전</h4>
            <small>1.5.2를 쓰던 브라우저와 접속 주소에서 실행하세요. 이전 데이터는 그대로 남습니다.</small>
            <button id="lt-legacy">이 브라우저의 1.5 설정 불러오기</button>
          </section>
        </div>
      </div>
    </div>`;
    document.querySelector('#extensions_settings2').append(panel);
    panel.querySelectorAll('button').forEach((b) => (b.type = 'button'));
    const tabs = [...panel.querySelectorAll('[data-page]')];
    tabs.forEach(
        (b, i) =>
            (b.onclick = () => {
                tabs.forEach((t) => t.setAttribute('aria-pressed', String(t === b)));
                panel.querySelectorAll('section').forEach((s, j) => (s.hidden = i !== j));
            }),
    );
    tabs[0].click();
}

function models(list = API_MODELS[settings.apiProvider] || []) {
    el('models').replaceChildren(...list.map((v) => new Option(v, v)));
}
function sync() {
    keyStatus();
    el('custom').hidden = settings.apiProvider !== 'custom';
    field('vertexai_region').parentElement.hidden = settings.apiProvider !== 'vertexai';
    field('includeCharDescription').disabled = settings.compactContext;
    field('includePersona').disabled = settings.compactContext;
    field('historyCount').parentElement.hidden = !settings.includeChatHistory;
    field('prefillContent').parentElement.hidden = !settings.prefillEnabled;
    el('summary').textContent =
        (providers[settings.apiProvider] || settings.apiProvider) +
        ' · ' +
        (settings.apiModel === 'default' ? '기본 모델' : settings.apiModel);
}
function render() {
    panel.querySelectorAll('[data-field]').forEach((input) => {
        const value = settings[input.dataset.field];
        if (input.type === 'checkbox') input.checked = value;
        else input.value = value === 'default' && input === field('apiModel') ? '' : value;
    });
    const names = [...Object.keys(BUILTIN_PRESETS), ...Object.keys(presets)];
    const current = new Option('현재 설정 (프리셋 미선택)', '');
    current.disabled = true;
    el('presets').replaceChildren(current, ...names.map((n) => new Option(n, n)));
    if (!names.includes(settings.activePreset)) settings.activePreset = '';
    el('presets').value = settings.activePreset;
    el('delete').disabled = !Object.hasOwn(presets, settings.activePreset);
    models();
    sync();
    syncVoice();
    refresh();
}
function download(data) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = 'LLM-Plus-' + Date.now() + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}
function applyData(data) {
    const s = data.settings;
    Object.assign(voices, data.voices ?? {});
    // Formerly "AI replies" included image replies, even when the delay option was off.
    if (!s.separateImageTranslation && s.autoTranslate) s.autoTranslateAfterImageGen = true;
    if (s.apiModel === CUSTOM_MODEL_VALUE || (s.apiProvider === 'custom' && s.customModel))
        s.apiModel = s.customModel || 'default';
    Object.assign(settings, s);
    settings.customModel = settings.apiModel === 'default' ? '' : settings.apiModel;
    for (const [name, p] of Object.entries(data.presets))
        if (!Object.hasOwn(BUILTIN_PRESETS, name)) presets[name] = p;
}
async function restore(data) {
    if (
        !(await callGenericPopup(
            '설정 ' +
                Object.keys(data.settings).length +
                '개와 프리셋 ' +
                Object.keys(data.presets).length +
                '개를 가져올까요? 같은 이름은 덮어씁니다.',
            POPUP_TYPE.CONFIRM,
        ))
    )
        return;
    stopAll();
    settings.activePreset = '';
    applyData(data);
    if (!Object.keys(data.settings).length && Object.keys(data.presets).length === 1) {
        const name = Object.keys(data.presets)[0];
        if (Object.hasOwn(presets, name)) {
            settings.activePreset = name;
            Object.assign(settings, getPresetData(presets[name]));
        }
    }
    save();
    render();
    if (settings.customApiKey) await commitKey();
}
function bind() {
    el('voice').oninput = (event) => {
        const [scope] = voiceScope(getContext());
        if (!scope) return;
        const value = event.target.value;
        if (value.trim()) voices[scope] = value;
        else delete voices[scope];
        save();
    };
    panel.querySelectorAll('[data-field]').forEach((input) => {
        const k = input.dataset.field;
        input.oninput = () => {
            if (!input.checkValidity() || (input.type === 'number' && input.value === '')) return;
            settings[k] =
                input.type === 'checkbox'
                    ? input.checked
                    : input.type === 'number'
                      ? input.valueAsNumber
                      : input.value;
            if (k === 'apiProvider') {
                settings.apiModel = 'default';
                field('apiModel').value = '';
                models();
            }
            if (k === 'apiModel' || k === 'apiProvider') {
                settings.apiModel = settings.apiModel.trim() || 'default';
                settings.customModel = settings.apiModel === 'default' ? '' : settings.apiModel;
            }
            if (promptKeys.includes(k)) {
                if (Object.hasOwn(presets, settings.activePreset)) {
                    presets[settings.activePreset] = getPresetData();
                } else {
                    settings.activePreset = '';
                    el('presets').value = '';
                }
            }
            if (k === 'enabled' && !settings.enabled) stopAll();
            if (k === 'customUrl' || !privateFields.includes(k)) save();
            else if (k === 'customApiKey') el('status').textContent = '키 입력 후 다른 칸을 누르면 저장됩니다';
            else el('status').textContent = '추가 헤더와 본문은 이 탭에서만 유지';
            sync();
            if (['enabled', 'showInputBtn', 'showTranslateBtn'].includes(k)) refresh();
        };
        if (k === 'customApiKey') {
            input.onpaste = () => setTimeout(() => void commitKey(), 0);
            input.onkeydown = (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    input.blur();
                }
            };
        }
        input.onchange = async () => {
            if (k === 'customApiKey' || k === 'customUrl') {
                if (k === 'customUrl' && input.checkValidity() && !settings.customApiKey.trim()) await save(true);
                else await commitKey();
            }
            if (input.type === 'number') input.value = settings[k];
            if (k === 'displayMode') {
                let changed = false;
                getContext().chat.forEach((m, id) => {
                    if (translated(m)) {
                        display(id);
                        changed = true;
                    }
                });
                if (changed) await getContext().saveChat();
            }
        };
    });
    const selected = () => el('presets').value;
    const preset = () => BUILTIN_PRESETS[selected()] ?? presets[selected()];
    const action = (name, fn) =>
        (el(name).onclick = () =>
            Promise.resolve()
                .then(fn)
                .catch((e) => notify(e.message, 'error')));
    el('presets').onchange = () => {
        if (!selected() || !preset()) return;
        Object.assign(settings, getPresetData(preset()), { activePreset: selected() });
        save();
        render();
    };
    async function createPreset(copy) {
        const title = copy ? '현재 프롬프트를 저장할 이름' : '새 프리셋 이름 (기본 프롬프트로 시작)';
        const name = (await callGenericPopup(title, POPUP_TYPE.INPUT))?.trim?.();
        if (!name) return;
        if (name in BUILTIN_PRESETS || name in presets) return notify('이미 사용 중인 이름입니다.', 'warning');
        presets[name] = getPresetData(copy ? settings : defaults);
        Object.assign(settings, presets[name], { activePreset: name });
        save();
        render();
    }
    action('new', () => createPreset(false));
    action('copy', () => createPreset(true));
    action('delete', async () => {
        const n = selected();
        if (!presets[n]) return notify('기본 프리셋은 유지됩니다.');
        if (await callGenericPopup('선택한 프리셋을 삭제할까요?', POPUP_TYPE.CONFIRM)) {
            delete presets[n];
            settings.activePreset = '';
            save();
            render();
        }
    });
    action('share', () =>
        download({ name: (selected() || '현재 설정').replace(/^\[기본\] /, ''), ...getPresetData() }),
    );
    action('export', () => download(portable(settings, presets, voices)));
    action('import', () => el('file').click());
    el('file').onchange = async (e) => {
        try {
            await restore(parseBackup(JSON.parse(await e.target.files[0].text()), defaults));
        } catch {
            notify('설정 또는 프리셋 JSON을 확인해 주세요.', 'error');
        } finally {
            e.target.value = '';
        }
    };
    action('legacy', () => restore(legacy()));
    action('unlink', async () => {
        connection = { url: settings.customUrl.trim(), secretId: '' };
        settings.customApiKey = '';
        field('customApiKey').value = '';
        await save(true);
        keyStatus();
        notify('연결을 해제했습니다. 키 자체는 실리태번 키 저장소에 남습니다.');
    });
    action('fetch', async () => {
        await commitKey();
        const list = await fetchCustomModels();
        models(list);
        notify(list.length + '개 모델을 불러왔습니다.');
    });
    action('run', () => runBatch());
    action('clear', () => runBatch(true));
    action('stop', () => {
        if (batch) batch.cancelled = true;
        for (const [id, j] of jobs) if (typeof id === 'number') j.abort();
    });
}

const pendingImages = new Map();
const knownImages = new WeakMap();

function imageKeys(m) {
    return new Set([
        ...Object.keys(m.extra?.autopic_images ?? {}),
        ...Object.values(m.extra?.autopic_image_slots ?? {})
            .map((slot) => slot?.src)
            .filter(Boolean),
        ...[...m.mes.matchAll(/<img\b[^>]*data-autopic-id=[^>]*>/gi)].map((match) => match[0]),
    ]);
}

function observeImages(id, updated = false) {
    const m = getContext().chat[id];
    if (!m?.mes || m.is_user || m.is_system) return;
    const old = knownImages.get(m);
    const keys = imageKeys(m);
    knownImages.set(m, { keys, swipe: m.swipe_id });
    if (!updated || !settings.enabled || !settings.autoTranslateAfterImageGen) return;
    if (pendingImages.has(id)) {
        checkImages(id, true);
    } else if (old && old.swipe === m.swipe_id && [...keys].some((key) => !old.keys.has(key)) && !translated(m)) {
        schedule(id, 250, 'autoTranslateAfterImageGen');
    }
}

function schedule(id, delay = 150, option = 'autoTranslate') {
    const valid = ticket(id);
    setTimeout(() => {
        if (valid() && settings.enabled && settings[option]) void translateMessage(id);
    }, delay);
}

function imageRequests(m) {
    const config = extension_settings.AutoPic;
    if (
        !config ||
        config.insertType === 'disabled' ||
        extension_settings.disabledExtensions?.some((name) => /(^|\/)AutoPic$/i.test(name))
    )
        return false;
    const text = m.mes
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"');
    if (/<autopic\b[^>]*>[\s\S]*?<\/autopic>/i.test(text)) return true;
    try {
        const re = config.promptInjection?.regex && RegexProvider.instance.get(config.promptInjection.regex);
        if (re) return re.test(text);
    } catch {
        /* Older AutoPic settings use the default tag. */
    }
    return /<pic\b[^>]*\bprompt\s*=/i.test(text);
}

function waitingSlots(m) {
    const slots = [...m.mes.matchAll(/data-autopic-slot="([^"]+)"/g)];
    return slots.map((match) => match[1]).filter((id) => !slotSource(m, id));
}

function slotSource(m, id) {
    return (
        m.extra?.autopic_image_slots?.[id]?.src ||
        m.swipe_info?.[m.swipe_id ?? 0]?.extra?.autopic_image_slots?.[id]?.src
    );
}

function handleReply(id) {
    observeImages(id);
    const m = getContext().chat[id];
    if (!settings.enabled || !m?.mes?.trim() || m.is_user || m.is_system || translated(m)) return;
    pendingImages.delete(id);
    const slots = waitingSlots(m);
    if (!slots.length && !imageRequests(m)) {
        if (settings.autoTranslate) schedule(id);
        return;
    }
    if (!settings.autoTranslateAfterImageGen) return;
    const task = { m, slots, swipe: m.swipe_id, cid: chatId(), text: m.mes, started: Date.now() };
    pendingImages.set(id, task);
    // Slot writes have no MESSAGE_UPDATED event. Check only pending replies.
    const poll = () => {
        if (pendingImages.get(id) !== task) return;
        checkImages(id, false);
        if (pendingImages.get(id) === task) setTimeout(poll, 800);
    };
    setTimeout(poll, 800);
}

function checkImages(id, updated) {
    const task = pendingImages.get(id);
    if (!task) return;
    const m = getContext().chat[id];
    if (
        !settings.enabled ||
        !settings.autoTranslateAfterImageGen ||
        m !== task.m ||
        chatId() !== task.cid ||
        m.swipe_id !== task.swipe ||
        Date.now() - task.started > 1800000
    ) {
        pendingImages.delete(id);
        return;
    }
    if (task.slots.length) {
        if (!task.slots.every((key) => slotSource(m, key))) return;
    } else {
        // Inline, replacement and separate-message modes update the source after saving.
        if (!updated || m.mes === task.text) return;
        const image =
            m.extra?.autopic_last_payload ||
            /data-autopic-id=/.test(m.mes) ||
            (extension_settings.AutoPic?.insertType === 'new' && !imageRequests(m));
        if (!image && imageRequests(m)) return;
    }
    pendingImages.delete(id);
    schedule(id, 250, 'autoTranslateAfterImageGen');
}

jQuery(() => {
    mount();
    const saved = extension_settings[key];
    if (saved) {
        try {
            applyData(parseBackup(saved, defaults));
            loadConnection(saved);
        } catch {
            notify('저장된 설정을 읽을 수 없습니다. 백업을 확인하세요.', 'error');
        }
    } else {
        try {
            const old = legacy();
            el('status').textContent = '이전 설정 발견 · 관리 탭에서 이전';
            el('legacy').textContent += ' (' + Object.keys(old.presets).length + '개 프리셋)';
        } catch {
            /* No previous data at this address. */
        }
    }
    bind();
    bindChoices();
    render();
    window.addEventListener('beforeunload', (event) => {
        if (savingKey || settings.customApiKey.trim()) {
            event.preventDefault();
            event.returnValue = true;
        }
    });
    eventSource.on(event_types.SETTINGS_UPDATED, () => {
        if (extension_settings[key]) el('status').textContent = '계정에 저장됨';
    });
    eventSource.on(event_types.CHAT_CHANGED, () => {
        stopAll();
        syncVoice();
        setTimeout(refresh, 0);
    });
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, (id) => {
        draw(Number(id));
        handleReply(Number(id));
    });
    eventSource.on(event_types.USER_MESSAGE_RENDERED, (id) => {
        draw(Number(id));
        if (settings.enabled && settings.autoTranslateUser) schedule(Number(id), 150, 'autoTranslateUser');
    });
    eventSource.on(event_types.MESSAGE_SWIPED, (id) => {
        const valid = ticket(Number(id));
        setTimeout(() => {
            if (valid()) onRow(Number(id));
        }, 0);
    });
    for (const event of [event_types.MESSAGE_UPDATED, event_types.MESSAGE_SWIPED, event_types.MESSAGE_EDITED]) {
        eventSource.on(event, (id) => {
            if (event !== event_types.MESSAGE_UPDATED) pendingImages.delete(Number(id));
            jobs.get(Number(id))?.abort();
            const m = getContext().chat[id];
            if (m?.extra?.bw_translation && !translated(m)) clearMessage(Number(id));
            observeImages(Number(id), event === event_types.MESSAGE_UPDATED);
            draw(Number(id));
        });
    }
    new MutationObserver((records) => {
        for (const r of records)
            for (const n of r.addedNodes) {
                if (n.nodeType !== 1) continue;
                if (n.matches('.mes[mesid]')) onRow(Number(n.getAttribute('mesid')));
                n.querySelectorAll('.mes[mesid]').forEach((row) => onRow(Number(row.getAttribute('mesid'))));
            }
    }).observe(document.querySelector('#chat'), { childList: true });
    $('#send_textarea').on('input.lt', () => {
        if (undo && $('#send_textarea').val() !== undo.result) {
            undo = undefined;
            drawInput();
        }
    });
    window.LLMTranslatorPlus = { translateMessage, getSettings: () => portable(settings, presets).settings };
});
