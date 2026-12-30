import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { URL } from 'url';
import { promisify } from 'util';
import { buildDeductionSummaryMarkdown, buildDeductionsRawExport, extractRolloutMeta } from './deductionReport';
import { groupPenaltySummary } from './groupPenalty';
import { extractQuestion } from './question';

const readdir = promisify(fs.readdir);
const readFile = promisify(fs.readFile);
const writeFile = promisify(fs.writeFile);
const stat = promisify(fs.stat);

/** 各 step 目录下的摘要缓存文件名（排除在 json 列表外） */
const SUMMARY_CACHE_FILE = '.agent_rl_viewer_summary.json';
const SUMMARY_CACHE_VERSION = 16;
const STEP_INDEX_FILE = 'index.jsonl';
const EXACT_ROLLOUT_MATCH_SCORE = 1_000_000;
const MIN_ROLLOUT_EDGE_MATCH_CHARS = 128;

/** 摘要接口并行读取上限（偏 IO 密集，可略高于 CPU 核数） */
const SUMMARY_READ_CONCURRENCY = 96;

/** 批量扣分报告接口并行读取上限 */
const STEP_DEDUCTION_READ_CONCURRENCY = 48;

/** 校验缓存时并行 stat 源 json 的并发 */
const SUMMARY_STAT_CONCURRENCY = 128;

interface SummaryCachePayload {
    version: number;
    files: string[];
    summaries: Record<string, unknown>[];
}

export interface RolloutServerHandle {
    port: number;
    token: string;
    baseUrl: string;
    dispose: () => void;
}

function isPathInsideRoot(root: string, target: string): boolean {
    const rootR = path.resolve(root);
    const targetR = path.resolve(target);
    const rel = path.relative(rootR, targetR);
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..');
}

function safeStepSegment(name: string): boolean {
    if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
        return false;
    }
    return name.startsWith('step_');
}

function safeJsonBasename(name: string): boolean {
    if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
        return false;
    }
    if (name === SUMMARY_CACHE_FILE) {
        return false;
    }
    return name.endsWith('.json');
}

function rolloutScore(r: Record<string, unknown>): number {
    if (r == null) {
        return 0;
    }
    if (typeof r.score === 'number') {
        return r.score;
    }
    if (typeof r.group_reward === 'number') {
        return r.group_reward;
    }
    if (typeof r.final_reward === 'number') {
        return r.final_reward;
    }
    /** 部分索引/导出使用首字母大写 Reward */
    if (typeof (r as { Reward?: unknown }).Reward === 'number') {
        return (r as { Reward: number }).Reward;
    }
    if (typeof r.reward_score === 'number') {
        return r.reward_score;
    }
    const reward = r.reward as { score?: number } | undefined;
    if (typeof reward?.score === 'number') {
        return reward.score;
    }
    const topInfo = r.reward_info as { final_reward?: number } | undefined;
    if (typeof topInfo?.final_reward === 'number') {
        return topInfo.final_reward;
    }
    const nestedInfo =
        (r.reward as { reward_info?: { final_reward?: number } } | undefined)?.reward_info;
    if (typeof nestedInfo?.final_reward === 'number') {
        return nestedInfo.final_reward;
    }
    return 0;
}


function arrayNumberAt(value: unknown, index: number): number | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }
    const n = value[index];
    return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function objectAt(value: unknown, index: number): Record<string, unknown> | undefined {
    if (Array.isArray(value)) {
        const item = value[index];
        return item && typeof item === 'object' && !Array.isArray(item)
            ? (item as Record<string, unknown>)
            : undefined;
    }
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function getSampleReward(
    sample: Record<string, unknown>,
    group: Record<string, unknown>,
    index: number,
    sampleField: 'single_reward' | 'group_reward' | 'final_reward',
    groupField: 'single_rewards' | 'group_rewards' | 'final_rewards'
): number | undefined {
    const direct = sample[sampleField];
    if (typeof direct === 'number' && Number.isFinite(direct)) {
        return direct;
    }
    return arrayNumberAt(group[groupField], index);
}

function rolloutInfoForSample(
    group: Record<string, unknown>,
    sample: Record<string, unknown>,
    rewardInfo: Record<string, unknown>,
    sampleIndex: number
): Record<string, unknown> | undefined {
    return (
        objectAt(sample.group_reward_rollout_info, sampleIndex) ||
        objectAt(sample.group_reward_rollout_infos, sampleIndex) ||
        objectAt(sample.rollout_info, sampleIndex) ||
        objectAt(sample.rollout_infos, sampleIndex) ||
        objectAt(rewardInfo.group_reward_rollout_info, sampleIndex) ||
        objectAt(rewardInfo.group_reward_rollout_infos, sampleIndex) ||
        objectAt(rewardInfo.rollout_info, sampleIndex) ||
        objectAt(rewardInfo.current_rollout_info, sampleIndex) ||
        objectAt(rewardInfo.rollout_infos, sampleIndex) ||
        objectAt(group.group_reward_rollout_info, sampleIndex) ||
        objectAt(group.group_reward_rollout_infos, sampleIndex) ||
        objectAt(group.rollout_info, sampleIndex) ||
        objectAt(group.rollout_infos, sampleIndex)
    );
}

function rolloutRunTimeSeconds(r: Record<string, unknown>): number | undefined {
    const rt = r.run_time;
    if (rt && typeof rt === 'object' && !Array.isArray(rt)) {
        const total = (rt as { total_time?: unknown }).total_time;
        if (typeof total === 'number' && Number.isFinite(total)) {
            return total;
        }
    }
    if (typeof rt === 'number' && Number.isFinite(rt)) {
        return rt;
    }
    if (typeof r.total_time === 'number' && Number.isFinite(r.total_time)) {
        return r.total_time;
    }
    if (typeof r.runtime === 'number' && Number.isFinite(r.runtime)) {
        return r.runtime;
    }
    const infoTop = r.reward_info as { reward_time?: unknown } | undefined;
    if (typeof infoTop?.reward_time === 'number' && Number.isFinite(infoTop.reward_time)) {
        return infoTop.reward_time;
    }
    const reward = r.reward as { reward_info?: { reward_time?: unknown } } | undefined;
    if (
        reward?.reward_info &&
        typeof reward.reward_info.reward_time === 'number' &&
        Number.isFinite(reward.reward_info.reward_time)
    ) {
        return reward.reward_info.reward_time;
    }
    return undefined;
}

function rolloutTokenCount(r: Record<string, unknown>): number | undefined {
    if (typeof r.Tokens === 'number' && Number.isFinite(r.Tokens)) {
        return r.Tokens;
    }
    if (typeof r.tokens === 'number' && Number.isFinite(r.tokens)) {
        return r.tokens;
    }
    const token = r.token as { token_info?: { total_tokens?: unknown } } | undefined;
    const total = token?.token_info?.total_tokens;
    return typeof total === 'number' && Number.isFinite(total) ? total : undefined;
}

/** 与 viewer：多模态 user 的 content 为数组时，仅拼接 type===text 的片段再抽问句 */
function contentToPlainTextForQuestion(content: unknown): string {
    if (typeof content === 'string') {
        return content;
    }
    if (!Array.isArray(content)) {
        return '';
    }
    const parts: string[] = [];
    for (const p of content as Array<{ type?: string; text?: unknown }>) {
        if (p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string') {
            parts.push(p.text);
        }
    }
    return parts.join('\n');
}

function isImageContentPart(part: unknown): boolean {
    if (!part || typeof part !== 'object') {
        return false;
    }
    const type = (part as { type?: unknown }).type;
    return type === 'image_url' || type === 'image';
}

function contentHasImage(content: unknown): boolean {
    if (!Array.isArray(content)) {
        return false;
    }
    return (content as unknown[]).some(isImageContentPart);
}

function rolloutHasGroundTruth(data: Record<string, unknown>, index = 0): boolean {
    // Online Wencai uses ground_truth as judge context, never the GT reward route.
    if (String(data.data_source ?? data.ori_data_source ?? '').includes('wencai_online_query')) {
        return false;
    }
    const flag = Array.isArray(data.has_ground_truth) ? data.has_ground_truth[index] : data.has_ground_truth;
    if (typeof flag === 'boolean') return flag;
    if (typeof data.hasGroundTruth === 'boolean') return data.hasGroundTruth;
    const gt = data.ground_truth;
    if (gt == null) {
        return false;
    }
    if (typeof gt === 'string') {
        return gt.trim().length > 0;
    }
    if (Array.isArray(gt)) {
        return gt.length > 0;
    }
    if (typeof gt === 'object') {
        return Object.keys(gt as object).length > 0;
    }
    return String(gt).trim().length > 0;
}


function messageContentToComparableText(content: unknown): string {
    if (typeof content === 'string') {
        return content.replace(/\r\n/g, '\n').trim();
    }
    if (!Array.isArray(content)) {
        return content == null ? '' : String(content).replace(/\r\n/g, '\n').trim();
    }
    const parts: string[] = [];
    for (const part of content as Array<{ type?: string; text?: unknown }>) {
        if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
            parts.push(part.text);
        }
    }
    return parts.join('\n').replace(/\r\n/g, '\n').trim();
}

function conversationHistoryHash(messages: unknown): string {
    if (!Array.isArray(messages)) {
        return 'no_history';
    }
    let lastUserIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i] as { role?: unknown };
        if (msg && msg.role === 'user') {
            lastUserIndex = i;
            break;
        }
    }
    if (lastUserIndex < 0) {
        return 'no_history';
    }
    const parts: string[] = [];
    for (let i = 0; i <= lastUserIndex; i++) {
        const msg = messages[i] as { role?: unknown; content?: unknown };
        if (!msg || typeof msg !== 'object' || msg.role === 'system') {
            continue;
        }
        const role = typeof msg.role === 'string' ? msg.role : 'unknown';
        const text = messageContentToComparableText(msg.content);
        if (role || text) {
            parts.push(role + '\n' + text);
        }
    }
    const history = parts.join('\n\n---\n\n').trim();
    if (!history) {
        return 'no_history';
    }
    return crypto.createHash('sha1').update(history).digest('hex').slice(0, 12);
}

function conversationKeyForQuestion(question: string, historyHash: string): string {
    return (historyHash || 'no_history') + '::' + (question || '未找到user内容');
}

interface RawRolloutSummaryEntry {
    file: string;
    summary: Record<string, unknown>;
    conversationHash: string;
    uid: string;
    signature: RolloutMatchSignature;
}

interface RawHistoryHashLookup {
    byUid: Map<string, RawRolloutSummaryEntry[]>;
    all: RawRolloutSummaryEntry[];
}

interface RolloutMatchSignature {
    role: string;
    finishReason: string;
    texts: string[];
}

interface RolloutMatchCandidate {
    signature: RolloutMatchSignature;
}

function terminalContentTexts(content: unknown): string[] {
    const texts: string[] = [];
    const add = (value: string): void => {
        const normalized = value.replace(/\r\n/g, '\n').trim();
        if (normalized && !texts.includes(normalized)) {
            texts.push(normalized);
        }
    };
    add(messageContentToComparableText(content));
    if (Array.isArray(content)) {
        const textParts = (content as Array<{ type?: unknown; text?: unknown }>)
            .filter(part => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
            .map(part => String(part.text));
        if (textParts.length > 0) {
            add(textParts[0]);
            add(textParts[textParts.length - 1]);
        }
    }
    return texts;
}

function rolloutMatchSignature(data: Record<string, unknown>): RolloutMatchSignature {
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const terminal =
        messages.length > 0 &&
        messages[messages.length - 1] &&
        typeof messages[messages.length - 1] === 'object'
            ? (messages[messages.length - 1] as { role?: unknown; content?: unknown })
            : {};
    return {
        role: typeof terminal.role === 'string' ? terminal.role : '',
        finishReason: typeof data.finish_reason === 'string' ? data.finish_reason : '',
        texts: terminalContentTexts(terminal.content)
    };
}

function commonPrefixLength(a: string, b: string): number {
    const limit = Math.min(a.length, b.length);
    let i = 0;
    while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
        i++;
    }
    return i;
}

function commonSuffixLength(a: string, b: string): number {
    const limit = Math.min(a.length, b.length);
    let i = 0;
    while (i < limit && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) {
        i++;
    }
    return i;
}

function rolloutMatchScore(target: RolloutMatchSignature, candidate: RolloutMatchSignature): number {
    if (!target.role || target.role !== candidate.role) {
        return 0;
    }
    if (target.finishReason && candidate.finishReason && target.finishReason !== candidate.finishReason) {
        return 0;
    }
    let best = 0;
    for (const targetText of target.texts) {
        for (const candidateText of candidate.texts) {
            if (targetText === candidateText) {
                best = Math.max(best, EXACT_ROLLOUT_MATCH_SCORE + targetText.length);
                continue;
            }
            best = Math.max(
                best,
                commonPrefixLength(targetText, candidateText),
                commonSuffixLength(targetText, candidateText)
            );
        }
    }
    return best;
}

function selectBestRolloutMatch<T extends RolloutMatchCandidate>(
    candidates: T[],
    target: RolloutMatchSignature
): T | undefined {
    const ranked = candidates
        .map(candidate => ({ candidate, score: rolloutMatchScore(target, candidate.signature) }))
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score);
    if (ranked.length === 0) {
        return undefined;
    }
    const top = ranked[0];
    const secondScore = ranked.length > 1 ? ranked[1].score : 0;
    if (top.score >= EXACT_ROLLOUT_MATCH_SCORE) {
        return top.score !== secondScore ? top.candidate : undefined;
    }
    const clearlyUnique =
        secondScore < MIN_ROLLOUT_EDGE_MATCH_CHARS ||
        (top.score >= secondScore + 64 && top.score >= secondScore * 1.2);
    return top.score >= MIN_ROLLOUT_EDGE_MATCH_CHARS && clearlyUnique
        ? top.candidate
        : undefined;
}

function selectMutualBestRolloutMatches<T extends RolloutMatchCandidate>(
    samples: Record<string, unknown>[],
    candidates: T[]
): Array<T | undefined> {
    const targets = samples.map(rolloutMatchSignature);
    const matches: Array<T | undefined> = new Array(samples.length).fill(undefined);
    const usedCandidates = new Set<number>();

    while (true) {
        const mutualPairs: Array<{ sampleIndex: number; candidateIndex: number }> = [];
        for (let sampleIndex = 0; sampleIndex < targets.length; sampleIndex++) {
            if (matches[sampleIndex]) {
                continue;
            }
            const rankedCandidates = candidates
                .map((candidate, candidateIndex) => ({
                    candidateIndex,
                    score: usedCandidates.has(candidateIndex)
                        ? 0
                        : rolloutMatchScore(targets[sampleIndex], candidate.signature)
                }))
                .filter(item => item.score >= MIN_ROLLOUT_EDGE_MATCH_CHARS)
                .sort((a, b) => b.score - a.score);
            if (
                rankedCandidates.length === 0 ||
                (rankedCandidates.length > 1 && rankedCandidates[0].score === rankedCandidates[1].score)
            ) {
                continue;
            }

            const candidateIndex = rankedCandidates[0].candidateIndex;
            const rankedSamples = targets
                .map((target, otherSampleIndex) => ({
                    sampleIndex: otherSampleIndex,
                    score: matches[otherSampleIndex]
                        ? 0
                        : rolloutMatchScore(target, candidates[candidateIndex].signature)
                }))
                .filter(item => item.score >= MIN_ROLLOUT_EDGE_MATCH_CHARS)
                .sort((a, b) => b.score - a.score);
            if (
                rankedSamples[0]?.sampleIndex === sampleIndex &&
                (rankedSamples.length === 1 || rankedSamples[0].score > rankedSamples[1].score)
            ) {
                mutualPairs.push({ sampleIndex, candidateIndex });
            }
        }
        if (mutualPairs.length === 0) {
            break;
        }
        for (const pair of mutualPairs) {
            if (!matches[pair.sampleIndex] && !usedCandidates.has(pair.candidateIndex)) {
                matches[pair.sampleIndex] = candidates[pair.candidateIndex];
                usedCandidates.add(pair.candidateIndex);
            }
        }
    }

    for (let sampleIndex = 0; sampleIndex < targets.length; sampleIndex++) {
        if (matches[sampleIndex]) {
            continue;
        }
        const remaining = candidates.filter((_, candidateIndex) => !usedCandidates.has(candidateIndex));
        const match = selectBestRolloutMatch(remaining, targets[sampleIndex]);
        if (match) {
            matches[sampleIndex] = match;
            usedCandidates.add(candidates.indexOf(match));
        }
    }
    return matches;
}

function rawCandidatesForGroup<T extends RolloutMatchCandidate & { uid?: string }>(
    candidates: T[],
    uid: string
): T[] {
    if (!uid) {
        return candidates;
    }
    const uidCandidates = candidates.filter(candidate => candidate.uid === uid);
    // Partial raw steps must not lend a different UID's question or data source to a group.
    return uidCandidates.length > 0 ? uidCandidates : candidates.filter(candidate => !candidate.uid);
}

function matchRawSummaryEntries(
    lookup: RawHistoryHashLookup | null | undefined,
    uid: string,
    samples: Record<string, unknown>[]
): Array<RawRolloutSummaryEntry | undefined> {
    if (!lookup) {
        return new Array(samples.length).fill(undefined);
    }
    const uidCandidates = uid ? (lookup.byUid.get(uid) || []) : [];
    if (samples.length === 1 && uidCandidates.length === 1) {
        return [uidCandidates[0]];
    }
    const candidates = rawCandidatesForGroup(lookup.all, uid);
    const matches = selectMutualBestRolloutMatches(samples, candidates);

    // Terminal-answer ambiguity must not split a group when every raw candidate
    // agrees on both the conversation history and current question.
    const consensus = candidates[0];
    const consensusQuestion = consensus?.summary.question;
    const hasConversationConsensus = Boolean(
        consensus &&
        candidates.every(candidate =>
            candidate.conversationHash === consensus.conversationHash &&
            candidate.summary.question === consensusQuestion
        )
    );
    return hasConversationConsensus
        ? matches.map(match => match || consensus)
        : matches;
}

function lastAssistantContent(messages: unknown): string {
    if (!Array.isArray(messages)) {
        return '';
    }
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i] as { role?: unknown; content?: unknown };
        if (msg && msg.role === 'assistant') {
            return messageContentToComparableText(msg.content);
        }
    }
    return '';
}

function rewardResponseTail(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const tag = '</think>';
    const idx = value.lastIndexOf(tag);
    const tail = (idx >= 0 ? value.substring(idx + tag.length) : value).trim();
    return tail || undefined;
}

function isGroupedRolloutFile(data: Record<string, unknown>): boolean {
    return Array.isArray(data.samples);
}

function assistantOnlyMessages(sample: Record<string, unknown>): Array<{ role?: string; content?: unknown }> {
    const messages = sample.messages;
    if (!Array.isArray(messages)) {
        return [];
    }
    return (messages as Array<{ role?: string; content?: unknown }>).filter(
        msg => msg && typeof msg === 'object' && msg.role === 'assistant'
    );
}

type GroupAdvantage = { value: number; singleZ: number; groupZ: number } |
    { value: number; finalZ: number };

/** conditional_gdpo, before the response-mask weighted whitening across the training batch. */
function groupAdvantages(group: Record<string, unknown>): GroupAdvantage[] {
    const samples = group.samples;
    if (!(Number(group.schema_version) >= 2) || !Array.isArray(samples) || samples.length < 2 ||
        group.group_reward_mapping_error || group.validate === true) return [];
    const gt = rolloutHasGroundTruth(group);
    const singles: number[] = [], groups: number[] = [], finals: number[] = [];
    for (const [i, sample] of samples.entries()) {
        if (!sample || typeof sample !== 'object' || Array.isArray(sample) ||
            sample.group_reward_rollout_info?.is_validation === true ||
            rolloutHasGroundTruth(group, i) !== gt) return [];
        const single = getSampleReward(sample, group, i, 'single_reward', 'single_rewards');
        const comparison = getSampleReward(sample, group, i, 'group_reward', 'group_rewards');
        if (gt) {
            const logged = getSampleReward(sample, group, i, 'final_reward', 'final_rewards');
            if (logged != null) finals.push(logged);
            else if (single != null && comparison != null) {
                finals.push(single === 1 ? Math.max(-1, single - comparison) : single);
            } else return [];
        } else {
            if (single == null || comparison == null) return [];
            singles.push(single);
            groups.push(comparison);
        }
    }
    // Keep every candidate in its original UID group, including failed and negative rewards.
    function normalize(values: number[]): number[] {
        if (values.every(x => x === values[0])) return values.map(() => 0);
        const mean = values.reduce((sum, x) => sum + x, 0) / values.length;
        const sd = Math.sqrt(values.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (values.length - 1));
        return values.map(x => (x - mean) / (sd + 1e-6));
    }
    if (gt) return normalize(finals).map(finalZ => ({ value: finalZ, finalZ }));
    const comparisonZ = normalize(groups);
    return normalize(singles).map((singleZ, i) => {
        const groupZ = comparisonZ[i];
        const value = singleZ + groupZ;
        return { value: Math.abs(value) < 1e-12 ? 0 : value, singleZ, groupZ };
    });
}

function normalizeGroupedSampleRollout(
    group: Record<string, unknown>,
    sample: Record<string, unknown>,
    file: string,
    sampleIndex: number,
    advantage: GroupAdvantage | undefined
): Record<string, unknown> {
    const groupReward = getSampleReward(sample, group, sampleIndex, 'group_reward', 'group_rewards');
    const finalReward = getSampleReward(sample, group, sampleIndex, 'final_reward', 'final_rewards');
    const singleReward = getSampleReward(sample, group, sampleIndex, 'single_reward', 'single_rewards');
    const usesSchemaV2 = Number(group.schema_version) >= 2;
    const hasGroundTruth = rolloutHasGroundTruth(group, sampleIndex);
    let effectiveFinalReward = finalReward;
    if (effectiveFinalReward == null && singleReward != null && groupReward != null) {
        if (!usesSchemaV2) effectiveFinalReward = singleReward * groupReward;
        else if (hasGroundTruth) effectiveFinalReward = singleReward === 1 ? Math.max(-1, singleReward - groupReward) : singleReward;
        else effectiveFinalReward = (Math.max(-1, Math.min(1, singleReward)) + Math.max(-1, Math.min(1, groupReward))) / 2;
    }
    const topGroupRewardInfo = group.group_reward_info && typeof group.group_reward_info === 'object' && !Array.isArray(group.group_reward_info)
        ? group.group_reward_info as Record<string, unknown>
        : {};
    const sampleGroupRewardInfo = sample.group_reward_info && typeof sample.group_reward_info === 'object' && !Array.isArray(sample.group_reward_info)
        ? sample.group_reward_info as Record<string, unknown>
        : {};
    let rewardInfo = { ...topGroupRewardInfo, ...sampleGroupRewardInfo };
    if (sample.rollout_infos != null && rewardInfo.rollout_infos == null) {
        rewardInfo.rollout_infos = sample.rollout_infos;
    }
    if (group.rollout_infos != null && rewardInfo.rollout_infos == null) {
        rewardInfo.rollout_infos = group.rollout_infos;
    }
    const currentRolloutInfo = rolloutInfoForSample(group, sample, rewardInfo, sampleIndex);
    if (currentRolloutInfo) {
        rewardInfo = {
            ...rewardInfo,
            ...currentRolloutInfo,
            rollout_info: currentRolloutInfo,
            current_rollout_info: currentRolloutInfo
        };
    }
    if (effectiveFinalReward != null && rewardInfo.final_reward == null) {
        rewardInfo.final_reward = effectiveFinalReward;
    }
    if (groupReward != null && rewardInfo.group_reward == null) {
        rewardInfo.group_reward = groupReward;
    }
    if (singleReward != null && rewardInfo.single_reward == null) {
        rewardInfo.single_reward = singleReward;
    }
    const rrTail = rewardResponseTail(rewardInfo.reward_response);
    if (rrTail != null) {
        rewardInfo.group_reward_response_tail = rrTail;
    }

    return {
        ...sample,
        messages: assistantOnlyMessages(sample),
        question: group.question,
        ground_truth: group.ground_truth,
        data_source: group.data_source,
        ori_data_source: group.ori_data_source,
        timestamp: group.timestamp,
        schema_version: group.schema_version,
        step: group.step,
        validate: group.validate,
        uid: group.uid,
        request_id:
            sample.request_id ??
            (group.uid != null ? `${String(group.uid)}#sample-${sampleIndex + 1}` : undefined),
        finish_reason: sample.finish_reason,
        // Keep the logged reward available for inspection and question-level averages.
        score: advantage?.value ?? effectiveFinalReward ?? singleReward ?? groupReward ?? rolloutScore(sample),
        group_advantage: advantage,
        hasGroundTruth,
        has_ground_truth: hasGroundTruth,
        group_reward: groupReward,
        final_reward: effectiveFinalReward,
        single_reward: singleReward,
        llm_reward: currentRolloutInfo?.llm_reward ?? rewardInfo.llm_reward,
        rollout_info: currentRolloutInfo,
        current_rollout_info: currentRolloutInfo,
        reward_info: rewardInfo,
        group_reward_response_tail: rrTail,
        __source_file: file,
        __sample_index: sampleIndex,
        __sample_count: Array.isArray(group.samples) ? group.samples.length : undefined
    };
}

function summaryScores(data: Record<string, unknown>) {
    const penalty = groupPenaltySummary(data);
    if (!penalty) return { score: rolloutScore(data) };
    return {
        score: penalty.final_reward,
        reward_score: data.reward_score,
        group_penalty: penalty
    };
}

function summarizeRollout(data: Record<string, unknown>, file: string): Record<string, unknown> {
    const messages = (data.messages as Array<{ role?: string; content?: unknown }>) || [];
    let extractedQuestion = '';
    let hasImage = false;
    for (let j = messages.length - 1; j >= 0; j--) {
        if (messages[j].role === 'user') {
            const c = messages[j].content;
            hasImage = contentHasImage(c);
            let raw = contentToPlainTextForQuestion(c);
            if (!raw.trim()) {
                raw = typeof c === 'string' ? c : JSON.stringify(c);
            }
            extractedQuestion = extractQuestion(raw);
            break;
        }
    }
    if (!extractedQuestion && typeof data.question === 'string') {
        extractedQuestion = extractQuestion(data.question);
    }
    if (!extractedQuestion) {
        extractedQuestion = '未找到user内容';
    }
    const conversationHash = conversationHistoryHash(messages);
    return {
        file,
        ...summaryScores(data),
        question: extractedQuestion,
        conversation_hash: conversationHash,
        conversation_key: conversationKeyForQuestion(extractedQuestion, conversationHash),
        hasImage,
        hasGroundTruth: rolloutHasGroundTruth(data),
        request_id: data.request_id,
        query_id: data.query_id,
        timestamp: data.timestamp,
        run_time: rolloutRunTimeSeconds(data),
        tokens: rolloutTokenCount(data),
        data_source: data.data_source,
        ori_data_source: data.ori_data_source,
        finish_reason: data.finish_reason
    };
}


function summarizeGroupedSample(
    group: Record<string, unknown>,
    sample: Record<string, unknown>,
    file: string,
    sampleIndex: number,
    sampleCount: number,
    advantage: GroupAdvantage | undefined,
    rawEntry?: RawRolloutSummaryEntry
): Record<string, unknown> {
    const normalized = normalizeGroupedSampleRollout(group, sample, file, sampleIndex, advantage);
    const rawQuestion = typeof group.question === 'string' ? group.question.trim() : '';
    let question = extractQuestion(rawQuestion) || '未找到user内容';
    const messagesForHistory = Array.isArray(sample.messages)
        ? sample.messages
        : (Array.isArray(group.messages) ? group.messages : []);
    let conversationHash = conversationHistoryHash(messagesForHistory);
    const rawSummary = rawEntry?.summary;
    if (rawEntry) {
        conversationHash = rawEntry.conversationHash;
        if (typeof rawSummary?.question === 'string' && rawSummary.question) {
            question = rawSummary.question;
        }
    }
    return {
        file,
        sample_index: sampleIndex,
        sample_count: sampleCount,
        schema_version: normalized.schema_version,
        score: rolloutScore(normalized),
        group_advantage: normalized.group_advantage,
        group_reward: normalized.group_reward,
        final_reward: normalized.final_reward,
        single_reward: normalized.single_reward,
        llm_reward: normalized.llm_reward,
        question,
        conversation_hash: conversationHash,
        conversation_key: conversationKeyForQuestion(question, conversationHash),
        hasImage: typeof rawSummary?.hasImage === 'boolean' ? rawSummary.hasImage : false,
        hasGroundTruth: normalized.hasGroundTruth,
        request_id: rawSummary?.request_id ?? normalized.request_id,
        query_id: rawSummary?.query_id ?? group.query_id,
        timestamp: rawSummary?.timestamp ?? group.timestamp,
        run_time: rawSummary?.run_time ?? rolloutRunTimeSeconds(normalized),
        tokens: rawSummary?.tokens ?? rolloutTokenCount(normalized),
        data_source: group.data_source ?? rawSummary?.data_source,
        ori_data_source: group.ori_data_source ?? rawSummary?.ori_data_source,
        finish_reason: rawSummary?.finish_reason ?? sample.finish_reason,
        uid: group.uid
    };
}


function pairedRawStepDir(groupStepDir: string): string | null {
    const base = path.basename(groupStepDir);
    let rawBase = '';
    if (base.endsWith('_groups')) {
        rawBase = base.substring(0, base.length - '_groups'.length);
    } else if (base.endsWith('_group')) {
        rawBase = base.substring(0, base.length - '_group'.length);
    }
    if (!rawBase || !safeStepSegment(rawBase)) {
        return null;
    }
    return path.join(path.dirname(groupStepDir), rawBase);
}

async function buildRawHistoryHashLookup(groupStepDir: string): Promise<RawHistoryHashLookup | null> {
    const rawStepDir = pairedRawStepDir(groupStepDir);
    if (!rawStepDir) {
        return null;
    }
    let names: string[];
    try {
        names = (await readdir(rawStepDir)).filter(f => safeJsonBasename(f)).sort();
    } catch {
        return null;
    }
    const lookup: RawHistoryHashLookup = { byUid: new Map(), all: [] };
    for (const file of names) {
        try {
            const data = JSON.parse(await readFile(path.join(rawStepDir, file), 'utf-8')) as Record<string, unknown>;
            const signature = rolloutMatchSignature(data);
            if (signature.role && signature.texts.length > 0) {
                const hash = conversationHistoryHash(data.messages);
                const uid = typeof data.uid === 'string' ? data.uid : '';
                const entry: RawRolloutSummaryEntry = {
                    file,
                    summary: summarizeRollout(data, file),
                    conversationHash: hash,
                    uid,
                    signature
                };
                lookup.all.push(entry);
                if (uid) {
                    const entries = lookup.byUid.get(uid) || [];
                    entries.push(entry);
                    lookup.byUid.set(uid, entries);
                }
            }
        } catch {
            /* 单个 raw rollout 损坏不影响其它匹配 */
        }
    }
    return lookup;
}

async function findMatchingRawRollout(
    groupStepDir: string,
    group: Record<string, unknown>,
    sample: Record<string, unknown>,
    sampleIndex: number
): Promise<{ file: string; data: Record<string, unknown> } | null> {
    const uid = typeof group.uid === 'string' ? group.uid : '';
    const rawStepDir = pairedRawStepDir(groupStepDir);
    if (!rawStepDir) {
        return null;
    }
    let names: string[];
    try {
        names = (await readdir(rawStepDir)).filter(f => safeJsonBasename(f)).sort();
    } catch {
        return null;
    }

    const candidates: Array<{
        file: string;
        data: Record<string, unknown>;
        signature: RolloutMatchSignature;
    }> = [];
    for (const file of names) {
        const fp = path.join(rawStepDir, file);
        try {
            const raw = await readFile(fp, 'utf-8');
            const data = JSON.parse(raw) as Record<string, unknown>;
            const signature = rolloutMatchSignature(data);
            if (signature.role && signature.texts.length > 0) {
                candidates.push({ file, data, signature });
            }
        } catch {
            /* 单个 rollout 损坏不影响其它匹配 */
        }
    }
    const uniqueUidCandidates = uid
        ? candidates.filter(candidate => candidate.data.uid === uid)
        : [];
    if (uniqueUidCandidates.length === 1) {
        return {
            file: uniqueUidCandidates[0].file,
            data: uniqueUidCandidates[0].data
        };
    }
    const groupSamples = Array.isArray(group.samples) ? group.samples : [];
    const validSamples = groupSamples
        .map((value, index) => ({ value, index }))
        .filter(item => item.value && typeof item.value === 'object' && !Array.isArray(item.value)) as Array<{
            value: Record<string, unknown>;
            index: number;
        }>;
    const groupCandidates = rawCandidatesForGroup(
        candidates.map(candidate => ({
            ...candidate,
            uid: typeof candidate.data.uid === 'string' ? candidate.data.uid : ''
        })),
        uid
    );
    const validSampleIndex = validSamples.findIndex(item => item.index === sampleIndex);
    if (validSampleIndex >= 0) {
        const matches = selectMutualBestRolloutMatches(
            validSamples.map(item => item.value),
            groupCandidates
        );
        const matched = matches[validSampleIndex];
        if (matched) {
            return { file: matched.file, data: matched.data };
        }
    }
    const fallback = selectBestRolloutMatch(groupCandidates, rolloutMatchSignature(sample));
    return fallback ? { file: fallback.file, data: fallback.data } : null;
}

function mergeRawMessagesWithGroupedFinalAssistant(
    rawMessages: unknown,
    sampleMessages: unknown
): unknown {
    if (!Array.isArray(rawMessages) || !Array.isArray(sampleMessages)) {
        return rawMessages;
    }
    let groupedAssistant: Record<string, unknown> | undefined;
    for (let i = sampleMessages.length - 1; i >= 0; i--) {
        const message = sampleMessages[i];
        if (message && typeof message === 'object' && message.role === 'assistant') {
            groupedAssistant = message as Record<string, unknown>;
            break;
        }
    }
    if (!groupedAssistant) {
        return rawMessages;
    }
    let rawAssistantIndex = -1;
    for (let i = rawMessages.length - 1; i >= 0; i--) {
        const message = rawMessages[i];
        if (message && typeof message === 'object' && message.role === 'assistant') {
            rawAssistantIndex = i;
            break;
        }
    }
    if (rawAssistantIndex < 0) {
        return rawMessages;
    }
    const merged = rawMessages.slice();
    const rawAssistant = merged[rawAssistantIndex];
    merged[rawAssistantIndex] = {
        ...(rawAssistant && typeof rawAssistant === 'object'
            ? (rawAssistant as Record<string, unknown>)
            : {}),
        ...groupedAssistant,
        role: 'assistant'
    };
    return merged;
}

async function buildGroupedSampleDetail(
    groupStepDir: string,
    group: Record<string, unknown>,
    sample: Record<string, unknown>,
    file: string,
    sampleIndex: number
): Promise<Record<string, unknown>> {
    const normalized = normalizeGroupedSampleRollout(group, sample, file, sampleIndex, groupAdvantages(group)[sampleIndex]);
    const groupRewardInfo =
        normalized.reward_info && typeof normalized.reward_info === 'object'
            ? (normalized.reward_info as Record<string, unknown>)
            : {};
    const embeddedSingleRewardInfo =
        sample.single_reward_info && typeof sample.single_reward_info === 'object'
            ? (sample.single_reward_info as Record<string, unknown>)
            : undefined;
    const matched = await findMatchingRawRollout(groupStepDir, group, sample, sampleIndex);
    if (!matched) {
        return {
            ...normalized,
            group_reward_info: groupRewardInfo,
            single_reward_info: embeddedSingleRewardInfo,
            __match_failed: true
        };
    }
    const rawRewardContainer =
        matched.data.reward && typeof matched.data.reward === 'object'
            ? (matched.data.reward as Record<string, unknown>)
            : undefined;
    const rawRewardInfo =
        matched.data.reward_info && typeof matched.data.reward_info === 'object'
            ? (matched.data.reward_info as Record<string, unknown>)
            : (rawRewardContainer?.reward_info && typeof rawRewardContainer.reward_info === 'object'
                ? (rawRewardContainer.reward_info as Record<string, unknown>)
                : {});
    const singleRewardInfo = embeddedSingleRewardInfo ?? rawRewardInfo;
    const mergedMessages = mergeRawMessagesWithGroupedFinalAssistant(
        matched.data.messages,
        sample.messages
    );
    return {
        ...matched.data,
        ...normalized,
        messages: mergedMessages,
        // 详情页分别渲染单轨迹与组级 reward。保留 reward_info 的兼容合并结构，
        // 但不再让 group_reward_info 的同名字段遮蔽 Single Reward 原始详情。
        single_reward_info: singleRewardInfo,
        group_reward_info: groupRewardInfo,
        // reward_info 保留普通 rollout 的 Single Reward 原始判分，Group Reward
        // 使用独立字段展示，避免 schema v2 的同名字段相互覆盖。
        reward_info: {
            ...rawRewardInfo,
            group_reward: normalized.group_reward,
            single_reward: normalized.single_reward,
            composite_final_reward: normalized.final_reward,
            rollout_info: normalized.rollout_info,
            current_rollout_info: normalized.current_rollout_info
        },
        request_id: matched.data.request_id ?? normalized.request_id,
        run_time: rolloutRunTimeSeconds(matched.data) ?? rolloutRunTimeSeconds(normalized),
        tokens: rolloutTokenCount(matched.data) ?? rolloutTokenCount(normalized),
        __matched_rollout_file: matched.file,
        __matched_rollout_step: path.basename(pairedRawStepDir(groupStepDir) || ''),
        __match_failed: false
    };
}

function summarizeRolloutEntries(
    data: Record<string, unknown>,
    file: string,
    rawHistoryLookup?: RawHistoryHashLookup | null
): Record<string, unknown>[] {
    if (!isGroupedRolloutFile(data)) {
        return [summarizeRollout(data, file)];
    }
    const samples = data.samples as unknown[];
    const validSamples = samples
        .map((sample, index) => ({ sample, index }))
        .filter(item => item.sample && typeof item.sample === 'object' && !Array.isArray(item.sample)) as Array<{
            sample: Record<string, unknown>;
            index: number;
        }>;
    const uid = typeof data.uid === 'string' ? data.uid : '';
    const rawMatches = matchRawSummaryEntries(
        rawHistoryLookup,
        uid,
        validSamples.map(item => item.sample)
    );
    const out: Record<string, unknown>[] = [];
    const advantages = groupAdvantages(data);
    for (let i = 0; i < validSamples.length; i++) {
        const { sample, index } = validSamples[i];
        out.push(summarizeGroupedSample(data, sample, file, index, samples.length, advantages[index], rawMatches[i]));
    }
    return out.length ? out : [summarizeRollout(data, file)];
}

function summarizeIndexEntry(data: Record<string, unknown>): Record<string, unknown> | null {
    const rawFile =
        data['轨迹文件名'] ??
        data.file ??
        data.filename ??
        data.rollout_file ??
        data.path;
    if (typeof rawFile !== 'string') {
        return null;
    }
    const file = path.basename(rawFile);
    if (!safeJsonBasename(file)) {
        return null;
    }
    const rawQuestion = typeof data.question === 'string' ? data.question.trim() : '';
    const question = extractQuestion(rawQuestion) || '未找到user内容';
    const conversationHash =
        typeof data.conversation_hash === 'string' && data.conversation_hash
            ? data.conversation_hash
            : (typeof data.history_hash === 'string' && data.history_hash ? data.history_hash : 'no_history');
    const hasImage =
        data.hasImage === true ||
        data.has_image === true ||
        (typeof data.image_count === 'number' && data.image_count > 0) ||
        (typeof data.imageCount === 'number' && data.imageCount > 0) ||
        contentHasImage(data.messages);
    return {
        file,
        ...summaryScores(data),
        question,
        conversation_hash: conversationHash,
        conversation_key: conversationKeyForQuestion(question, conversationHash),
        hasImage,
        hasGroundTruth: rolloutHasGroundTruth(data),
        request_id: data.request_id,
        query_id: data.query_id,
        timestamp: data.timestamp,
        run_time: rolloutRunTimeSeconds(data),
        tokens: rolloutTokenCount(data),
        data_source: data.data_source,
        ori_data_source: data.ori_data_source,
        finish_reason: data.finish_reason,
        phase: data['阶段'] ?? data.phase,
        step: data.step
    };
}

async function tryReadStepIndexSummaries(stepDir: string): Promise<Record<string, unknown>[] | null> {
    let raw: string;
    try {
        raw = await readFile(path.join(stepDir, STEP_INDEX_FILE), 'utf-8');
    } catch {
        return null;
    }
    const summaries: Record<string, unknown>[] = [];
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
        const s = line.trim();
        if (!s) {
            continue;
        }
        try {
            const item = JSON.parse(s) as Record<string, unknown>;
            const summary = summarizeIndexEntry(item);
            if (summary) {
                summaries.push(summary);
            }
        } catch {
            /* 单行索引损坏不影响其它轨迹展示 */
        }
    }
    return summaries.length > 0 ? summaries : null;
}

function summarizeRolloutFailed(file: string): Record<string, unknown> {
    return {
        file,
        score: 0,
        question: '（JSON 解析失败或文件损坏）',
        request_id: undefined,
        timestamp: undefined,
        run_time: undefined
    };
}

async function maxSourceMtimeMs(stepDir: string, sortedFiles: string[]): Promise<number> {
    let max = 0;
    for (let i = 0; i < sortedFiles.length; i += SUMMARY_STAT_CONCURRENCY) {
        const chunk = sortedFiles.slice(i, i + SUMMARY_STAT_CONCURRENCY);
        const times = await Promise.all(
            chunk.map(async f => {
                const st = await stat(path.join(stepDir, f));
                return st.mtimeMs;
            })
        );
        for (const t of times) {
            if (t > max) {
                max = t;
            }
        }
    }
    return max;
}

async function tryReadSummaryCache(
    stepDir: string,
    sortedFiles: string[]
): Promise<Record<string, unknown>[] | null> {
    const cachePath = path.join(stepDir, SUMMARY_CACHE_FILE);
    let cstat: fs.Stats;
    try {
        cstat = await stat(cachePath);
    } catch {
        return null;
    }
    let raw: string;
    try {
        raw = await readFile(cachePath, 'utf-8');
    } catch {
        return null;
    }
    let payload: SummaryCachePayload;
    try {
        payload = JSON.parse(raw) as SummaryCachePayload;
    } catch {
        return null;
    }
    if (
        payload.version !== SUMMARY_CACHE_VERSION ||
        !Array.isArray(payload.files) ||
        !Array.isArray(payload.summaries) ||
        payload.files.length !== sortedFiles.length
    ) {
        return null;
    }
    for (let i = 0; i < sortedFiles.length; i++) {
        if (payload.files[i] !== sortedFiles[i]) {
            return null;
        }
    }
    const maxMtime = await maxSourceMtimeMs(stepDir, sortedFiles);
    if (maxMtime > cstat.mtimeMs + 500) {
        return null;
    }
    return payload.summaries;
}

async function writeSummaryCache(
    stepDir: string,
    sortedFiles: string[],
    summaries: Record<string, unknown>[]
): Promise<void> {
    const cachePath = path.join(stepDir, SUMMARY_CACHE_FILE);
    const body: SummaryCachePayload = {
        version: SUMMARY_CACHE_VERSION,
        files: sortedFiles,
        summaries
    };
    await writeFile(cachePath, JSON.stringify(body), 'utf-8');
}

/**
 * 只枚举 rollout 根目录下的 step_* 文件夹，不对每个目录做 readdir 统计 json 数量。
 * 若在每个 step 内对海量 .json 做全量 readdir，/api/steps 极易超过一分钟，触发前端超时。
 */
function resolveStepDir(rolloutRoot: string, stepName: string): string {
    const root = path.resolve(rolloutRoot);
    if (path.basename(root) === stepName && safeStepSegment(stepName)) {
        return root;
    }
    return path.join(root, stepName);
}

async function scanStepFolders(rolloutFolder: string): Promise<
    { name: string; path: string; fileCount: number | null }[]
> {
    const steps: { name: string; path: string; fileCount: number | null }[] = [];
    const rootBase = path.basename(path.resolve(rolloutFolder));
    if (safeStepSegment(rootBase)) {
        let fileCount: number | null = null;
        try {
            const entries = await fs.promises.readdir(rolloutFolder, { withFileTypes: true });
            fileCount = entries.filter(ent => ent.isFile() && safeJsonBasename(ent.name)).length;
        } catch {
            fileCount = null;
        }
        return [{ name: rootBase, path: rolloutFolder, fileCount }];
    }
    let entries: fs.Dirent[];
    try {
        entries = await fs.promises.readdir(rolloutFolder, { withFileTypes: true });
    } catch {
        return steps;
    }
    for (const ent of entries) {
        if (!ent.name.startsWith('step_') || !ent.isDirectory()) {
            continue;
        }
        const fullPath = path.join(rolloutFolder, ent.name);
        steps.push({ name: ent.name, path: fullPath, fileCount: null });
    }
    steps.sort((a, b) => {
        const numA = parseInt(a.name.replace('step_', ''), 10);
        const numB = parseInt(b.name.replace('step_', ''), 10);
        return (isNaN(numA) ? 0 : numA) - (isNaN(numB) ? 0 : numB);
    });
    return steps;
}

function json(res: http.ServerResponse, code: number, body: unknown): void {
    const s = JSON.stringify(body);
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(s)
    });
    res.end(s);
}

function forbidden(res: http.ServerResponse): void {
    json(res, 403, { error: 'Forbidden' });
}

function notFound(res: http.ServerResponse): void {
    json(res, 404, { error: 'Not Found' });
}

function mediaContentType(filePath: string): string {
    switch (path.extname(filePath).toLowerCase()) {
        case '.css':
            return 'text/css; charset=utf-8';
        case '.js':
            return 'application/javascript; charset=utf-8';
        case '.svg':
            return 'image/svg+xml';
        case '.png':
            return 'image/png';
        case '.jpg':
        case '.jpeg':
            return 'image/jpeg';
        case '.woff2':
            return 'font/woff2';
        case '.woff':
            return 'font/woff';
        case '.ttf':
            return 'font/ttf';
        default:
            return 'application/octet-stream';
    }
}

/**
 * 在 127.0.0.1 上启动本地服务：提供 viewer 页面与 /api/steps、/api/summary、/api/rollout。
 */
export function startRolloutServer(rolloutRoot: string, extensionMediaDir: string): Promise<RolloutServerHandle> {
    const token = crypto.randomBytes(24).toString('hex');
    const viewerPath = path.join(extensionMediaDir, 'viewer.html');

    const server = http.createServer(async (req, res) => {
        try {
            const u = new URL(req.url || '/', 'http://127.0.0.1');
            const pathname = u.pathname.replace(/\/$/, '') || '/';

            if (pathname === '/' || pathname === '/viewer.html' || pathname === '/index.html') {
                let html = fs.readFileSync(viewerPath, 'utf-8');
                const inject = `<script>window.__AGENT_RL_API_TOKEN__=${JSON.stringify(token)};</script>`;
                html = html.replace('</head>', `${inject}</head>`);
                const buf = Buffer.from(html, 'utf-8');
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
                res.end(buf);
                return;
            }

            if (!pathname.startsWith('/api/')) {
                const mediaRelativePath = pathname.replace(/^\/+/, '');
                if (mediaRelativePath) {
                    const mediaFilePath = path.join(extensionMediaDir, mediaRelativePath);
                    if (isPathInsideRoot(extensionMediaDir, mediaFilePath) && fs.existsSync(mediaFilePath) && fs.statSync(mediaFilePath).isFile()) {
                        const buf = await readFile(mediaFilePath);
                        res.writeHead(200, {
                            'Content-Type': mediaContentType(mediaFilePath),
                            'Content-Length': buf.length,
                            'Cache-Control': 'public, max-age=3600'
                        });
                        res.end(buf);
                        return;
                    }
                }
            }

            const apiToken = u.searchParams.get('token') || '';
            if (apiToken !== token) {
                forbidden(res);
                return;
            }

            if (pathname === '/api/steps') {
                const steps = await scanStepFolders(rolloutRoot);
                json(res, 200, { steps, rootFolder: rolloutRoot });
                return;
            }

            if (pathname === '/api/summary') {
                const stepName = u.searchParams.get('step') || '';
                const skipCache = u.searchParams.get('nocache') === '1' || u.searchParams.get('nocache') === 'true';
                if (!safeStepSegment(stepName)) {
                    json(res, 400, { error: 'Invalid step' });
                    return;
                }
                const stepDir = resolveStepDir(rolloutRoot, stepName);
                if (!isPathInsideRoot(rolloutRoot, stepDir)) {
                    forbidden(res);
                    return;
                }

                // A flat index cannot provide all peers for group normalization.
                const indexedSummaries = pairedRawStepDir(stepDir) ? null : await tryReadStepIndexSummaries(stepDir);
                if (indexedSummaries) {
                    json(res, 200, {
                        summaries: indexedSummaries,
                        fromCache: false,
                        fromIndex: true
                    });
                    return;
                }

                let names: string[];
                try {
                    names = (await readdir(stepDir)).filter(f => safeJsonBasename(f)).sort();
                } catch {
                    json(res, 404, { error: 'Step not found' });
                    return;
                }
                const fileJobs = names
                    .map(file => ({ file, fp: path.join(stepDir, file) }))
                    .filter(({ fp }) => isPathInsideRoot(rolloutRoot, fp));
                const rawHistoryLookup = await buildRawHistoryHashLookup(stepDir);

                if (!skipCache && fileJobs.length > 0) {
                    const cached = await tryReadSummaryCache(
                        stepDir,
                        fileJobs.map(j => j.file)
                    );
                    if (cached) {
                        json(res, 200, { summaries: cached, fromCache: true });
                        return;
                    }
                }

                const summaries: Record<string, unknown>[] = [];
                for (let i = 0; i < fileJobs.length; i += SUMMARY_READ_CONCURRENCY) {
                    const chunk = fileJobs.slice(i, i + SUMMARY_READ_CONCURRENCY);
                    const batch = await Promise.all(
                        chunk.map(async ({ file, fp }) => {
                            try {
                                const raw = await readFile(fp, 'utf-8');
                                const data = JSON.parse(raw) as Record<string, unknown>;
                                return summarizeRolloutEntries(data, file, rawHistoryLookup);
                            } catch {
                                return summarizeRolloutFailed(file);
                            }
                        })
                    );
                    for (const s of batch) {
                        if (Array.isArray(s)) {
                            summaries.push(...s);
                        } else {
                            summaries.push(s);
                        }
                    }
                }

                if (fileJobs.length > 0) {
                    try {
                        await writeSummaryCache(
                            stepDir,
                            fileJobs.map(j => j.file),
                            summaries
                        );
                    } catch {
                        /* 缓存写入失败不影响返回摘要 */
                    }
                }

                json(res, 200, { summaries, fromCache: false });
                return;
            }

            if (pathname === '/api/rollout') {
                const stepName = u.searchParams.get('step') || '';
                const file = u.searchParams.get('file') || '';
                const sampleParam = u.searchParams.get('sample');
                const sampleIndex = sampleParam == null ? null : parseInt(sampleParam, 10);
                if (
                    !safeStepSegment(stepName) ||
                    !safeJsonBasename(file) ||
                    (sampleParam != null && (!Number.isInteger(sampleIndex) || (sampleIndex ?? -1) < 0))
                ) {
                    json(res, 400, { error: 'Invalid step or file' });
                    return;
                }
                const fp = path.join(resolveStepDir(rolloutRoot, stepName), file);
                if (!isPathInsideRoot(rolloutRoot, fp)) {
                    forbidden(res);
                    return;
                }
                try {
                    const raw = await readFile(fp, 'utf-8');
                    const data = JSON.parse(raw) as Record<string, unknown>;
                    if (sampleIndex != null) {
                        if (!Array.isArray(data.samples) || sampleIndex >= data.samples.length) {
                            json(res, 404, { error: 'Sample not found' });
                            return;
                        }
                        const sample = data.samples[sampleIndex];
                        if (!sample || typeof sample !== 'object' || Array.isArray(sample)) {
                            json(res, 404, { error: 'Sample not found' });
                            return;
                        }
                        const detail = await buildGroupedSampleDetail(
                            path.dirname(fp),
                            data,
                            sample as Record<string, unknown>,
                            file,
                            sampleIndex
                        );
                        json(res, 200, detail);
                        return;
                    }
                    json(res, 200, data);
                } catch {
                    json(res, 404, { error: 'File not found' });
                }
                return;
            }

            if (pathname === '/api/step-deduction-reports') {
                const stepName = u.searchParams.get('step') || '';
                if (!safeStepSegment(stepName)) {
                    json(res, 400, { error: 'Invalid step' });
                    return;
                }
                const modeParam = (u.searchParams.get('mode') || 'deductions').toLowerCase();
                const mode = modeParam === 'report' ? 'report' : 'deductions';
                const stepDir = resolveStepDir(rolloutRoot, stepName);
                if (!isPathInsideRoot(rolloutRoot, stepDir)) {
                    forbidden(res);
                    return;
                }
                let names: string[];
                try {
                    names = (await readdir(stepDir)).filter(f => safeJsonBasename(f)).sort();
                } catch {
                    json(res, 404, { error: 'Step not found' });
                    return;
                }
                const items: {
                    file: string;
                    text: string | null;
                    meta?: ReturnType<typeof extractRolloutMeta>;
                    parseError?: string;
                }[] = [];
                const fileJobs = names
                    .map(file => ({ file, fp: path.join(stepDir, file) }))
                    .filter(({ fp }) => isPathInsideRoot(rolloutRoot, fp));

                for (let i = 0; i < fileJobs.length; i += STEP_DEDUCTION_READ_CONCURRENCY) {
                    const chunk = fileJobs.slice(i, i + STEP_DEDUCTION_READ_CONCURRENCY);
                    const batch = await Promise.all(
                        chunk.map(async ({ file, fp }) => {
                            try {
                                const raw = await readFile(fp, 'utf-8');
                                const data = JSON.parse(raw) as Record<string, unknown>;
                                const text =
                                    mode === 'report'
                                        ? buildDeductionSummaryMarkdown(data)
                                        : buildDeductionsRawExport(data);
                                const meta = extractRolloutMeta(data);
                                return { file, text, meta };
                            } catch {
                                return { file, text: null as string | null, parseError: 'json_parse_failed' };
                            }
                        })
                    );
                    for (const b of batch) {
                        items.push(b);
                    }
                }

                json(res, 200, { step: stepName, mode, totalFiles: items.length, items });
                return;
            }

            notFound(res);
        } catch (e) {
            json(res, 500, { error: e instanceof Error ? e.message : 'Internal error' });
        }
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            const addr = server.address();
            const port = typeof addr === 'object' && addr && 'port' in addr ? addr.port : 0;
            const baseUrl = `http://127.0.0.1:${port}`;
            resolve({
                port,
                token,
                baseUrl,
                dispose: () => {
                    server.close();
                }
            });
        });
    });
}
