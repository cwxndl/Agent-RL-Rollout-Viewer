"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.groupPenaltySummary = groupPenaltySummary;
/** Only the two values needed by score consumers belong in a step summary. */
function groupPenaltySummary(rollout) {
    const penalty = rollout.group_penalty;
    if (!penalty || typeof penalty !== 'object')
        return undefined;
    const { final_reward, total_penalty } = penalty;
    if (typeof final_reward !== 'number' || !Number.isFinite(final_reward))
        return undefined;
    return {
        final_reward,
        total_penalty: typeof total_penalty === 'number' && Number.isFinite(total_penalty)
            ? total_penalty : undefined
    };
}
//# sourceMappingURL=groupPenalty.js.map