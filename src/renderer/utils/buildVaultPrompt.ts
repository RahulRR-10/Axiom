import type { SearchResult } from '../../shared/types';

const MAX_CONTEXT_CHARS = 4800; // ~1200 tokens

const DEFAULT_SYSTEM_PROMPT = [
    'You are a study assistant.',
    '',
    'Answer based on the study material provided below.',
    'If the material does not contain enough information, make it clear which parts of your answer come from the material and which are from general knowledge.',
].join('\n');

export function buildVaultPrompt(
    question: string,
    chunks: SearchResult[],
    systemPrompt?: string,
): string {
    let budget = MAX_CONTEXT_CHARS;
    const trimmed: SearchResult[] = [];

    for (const chunk of chunks) {
        if (budget <= 0) break;
        trimmed.push(chunk);
        budget -= chunk.text.length;
    }

    const material =
        trimmed.length > 0
            ? trimmed
                .map((c) => {
                    const loc = c.page_or_slide ? ` — Page ${c.page_or_slide}` : '';
                    return `[File: ${c.file_name}${loc}]\n${c.text}`;
                })
                .join('\n\n')
            : null;

    const system = systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT;

    return [
        system,
        '',
        ...(material
            ? ['STUDY MATERIAL', '--------------', material, '']
            : []),
        'QUESTION',
        '--------',
        question,
    ].join('\n');
}
