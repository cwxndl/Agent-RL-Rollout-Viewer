// Run after compiling: node --test test/groupRewards.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { startRolloutServer } = require('../out/rolloutServer');
const media = path.resolve(__dirname, '../media');

function viewer() {
    const html = fs.readFileSync(path.join(media, 'viewer.html'), 'utf8');
    const script = html.split('<script>')[1].split('</script>')[0];
    const ui = {
        document: {
            addEventListener() {},
            createElement() { return { get innerHTML() { return String(this.textContent); } }; }
        },
        window: { location: { href: 'http://localhost/', search: '' }, addEventListener() {} },
        console, URL, URLSearchParams
    };
    vm.runInNewContext(script, ui);
    return ui;
}

const sample = {
    group_reward_rollout_info: {
        turns: 3, turn_penalty: 0, turn_bonus: 0.1,
        think_tokens: 3546, think_length_penalty: 0, think_length_bonus: .0273,
        answer_tokens: 538, answer_length_penalty: 0, answer_length_bonus: 0,
        applied_bonus: .10, applied_penalty: 0, scores: { gain_total: .9 }
    },
    messages: [{role: 'assistant', content: 'ok'}]
};
const online = {
    schema_version: 2, data_source: 'wencai_online_query_group',
    ground_truth: 'reference', has_ground_truth: [true, true, true],
    question: 'online', single_rewards: [1, 0.5, 0], group_rewards: [.8, 1, .9],
    final_rewards: [.9, .75, .45], samples: [sample, sample, sample]
};

test('GDPO display, reference routing, fallbacks and cache consistency', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-GDPO-'));
    const step = 'step_85_groups';
    const dir = path.join(root, step);
    fs.mkdirSync(dir);
    // A partial raw step may contain one unrelated UID with identical text.
    const rawDir = path.join(root, 'step_85');
    fs.mkdirSync(rawDir);
    fs.writeFileSync(path.join(rawDir, 'unrelated.json'), JSON.stringify({
        uid: 'different', data_source: online.data_source, question: 'other', messages: sample.messages
    }));
    function add(name, fields) {
        fs.writeFileSync(path.join(dir, name + '.json'),
            JSON.stringify({ ...online, uid: name, question: name, ...fields }));
    }
    add('online', {});
    add('gt', { data_source: 'event_prediction', final_rewards: [.7, .5, .3] });
    add('derived', { data_source: 'event_prediction', final_rewards: undefined });
    add('flat', { single_rewards: [1, 1, 1], group_rewards: [.9, .9, .9], final_rewards: [.95, .95, .95] });
    add('single', { samples: [sample] });
    add('missing', { single_rewards: [1, null, 0] });
    add('legacy', { schema_version: 1, final_rewards: undefined });
    add('val', { validate: true });
    add('direct', { data_source: 'prefix_wencai_online_query_val_group',
        single_rewards: undefined, group_rewards: undefined,
        samples: [1, 1, 1].map((v, i) => ({ ...sample, single_reward: v, group_reward: i - 1 })) });
    fs.writeFileSync(path.join(dir, '.agent_rl_viewer_summary.json'),
        JSON.stringify({version: 13, files: fs.readdirSync(dir).sort(), summaries: []}));
    const server = await startRolloutServer(root, media);
    t.after(() => { server.dispose(); fs.rmSync(root, {recursive: true, force: true}); });
    const request = async url => {
        const response = await fetch(server.baseUrl + '/api/' + url + '&token=' + server.token);
        assert.equal(response.status, 200);
        return response.json();
    };
    const result = await request('summary?step=' + step);
    assert.equal(result.fromCache, false);
    const cached = await request('summary?step=' + step);
    assert.equal(cached.fromCache, true);
    assert.deepEqual(cached.summaries, result.summaries);
    const ui = viewer();
    const rows = name => result.summaries.filter(r => r.file === name + '.json');
    const scores = rows('online');
    assert.equal(scores.length, 3);
    assert.ok(scores.every(r => !r.hasGroundTruth));
    assert.ok(rows('gt').every(r => r.hasGroundTruth));
    assert.ok(rows('gt').every(r => r.data_source === 'event_prediction' && r.question === 'gt'));
    assert.equal(rows('gt')[1].group_advantage.value, 0);
    assert.ok(Math.abs(rows('gt')[0].score - .2 / (.2 + 1e-6)) < 1e-9);
    assert.ok(Math.abs(rows('derived')[0].final_reward - .2) < 1e-9);
    assert.equal(rows('derived')[1].final_reward, .5);
    assert.equal(rows('direct')[0].hasGroundTruth, false);
    assert.ok(Math.abs(rows('direct')[0].score + 1 / (1 + 1e-6)) < 1e-9);
    assert.ok(rows('flat').every(r => r.score === 0));
    for (const name of ['single', 'missing', 'legacy', 'val']) {
        assert.ok(rows(name).every(r => !r.group_advantage && r.score === r.final_reward));
    }
    assert.equal(rows('legacy')[0].score, .8);
    assert.equal(ui.rolloutHasGroundTruth(online), false);
    const cluster = ui.buildQuestionClustersFromSummaries(scores)[0];
    assert.equal(cluster.rollouts[0].sample_index, 1);
    assert.equal(cluster.avgScore, .7);
    assert.ok(cluster.variance > 0);
    assert.equal(ui.sortRolloutsByMetric(scores, 'single')[0].sample_index, 0);
    const exported = await ui.aggregateSummariesForExportAsync(scores, 'logged');
    assert.equal(exported[0].avgScore, .7);
    assert.equal(exported[0].repSampleIndex, 0);
    for (const name of ['online', 'gt', 'flat']) {
        for (const row of rows(name)) {
            const full = await request('rollout?step=' + step + '&file=' + row.file + '&sample=' + row.sample_index);
            assert.deepEqual(full.group_advantage, row.group_advantage);
            assert.equal(full.__match_failed, true);
            assert.equal(ui.rolloutFinalReward(full), row.score);
            assert.equal(ui.rolloutLoggedFinal(full), row.final_reward);
            const card = ui.renderRolloutItem(row, 0, 0, 2, -2);
            assert.ok(card.includes(ui.formatAdvantage(row.score)));
            assert.match(card, /is-signed/);
            const detail = ui.renderRewardInfo(full);
            assert.match(detail, /累计 Think/);
            assert.match(detail, /3,546 tokens/);
            assert.match(detail, /[+]0\.0273/);
            assert.match(detail, /[+]0\.1000/);
            assert.match(detail, /538 tokens/);
            assert.match(detail, /3 轮/);
            assert.match(detail, /整批白化前/);
            assert.match(detail, name === 'gt' ? /标准答案 \(ground_truth\)/ : /评估参考 \(ground_truth\)/);
            assert.ok(ui.renderMetadata(full).includes(ui.formatAdvantage(row.score)));
        }
    }
});

test('group_penalty drives card, statistics, export and indexed summaries', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-penalty-'));
    const dir = path.join(root, 'step_1');
    fs.mkdirSync(dir);
    const penalty = {
        correct_count: 6, penalty_eligible: true, think_eligible: true, turn_eligible: true,
        think_median: 2130, turn_median: 5, think_penalty: .1, turn_penalty: .05,
        total_penalty: .15, final_reward: .85
    };
    const original = {
        question: 'test', reward_score: 1, reward_info: { final_reward: 1 },
        total_think_tokens: 6025, assistant_turns: 7, group_penalty: penalty
    };
    const other = { question: 'test', reward_score: .9, group_penalty: {
        ...penalty, penalty_eligible: false, think_median: null, turn_median: null,
        think_penalty: 0, turn_penalty: 0, total_penalty: 0, final_reward: .9
    }};
    const entries = [{ file: 'a.json', ...original }, { file: 'b.json', ...other }];
    for (const entry of entries) fs.writeFileSync(path.join(dir, entry.file), JSON.stringify(entry));
    fs.writeFileSync(path.join(dir, '.agent_rl_viewer_summary.json'), JSON.stringify({
        version: 14, files: entries.map(x => x.file), summaries: []
    }));
    const server = await startRolloutServer(root, media);
    t.after(() => { server.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
    async function request(url) {
        const response = await fetch(server.baseUrl + '/api/' + url + '?step=step_1&token=' + server.token);
        assert.equal(response.status, 200);
        return response.json();
    }
    const { summaries, fromCache } = await request('summary');
    assert.equal(fromCache, false);
    assert.deepEqual(summaries.map(r => r.score), [.85, .9]);
    assert.deepEqual((await request('summary')).summaries, summaries);
    const ui = viewer();
    const cluster = ui.buildQuestionClustersFromSummaries(summaries)[0];
    assert.equal(cluster.rollouts[0].file, 'b.json');
    assert.equal(cluster.avgScore, .875);
    assert.equal(cluster.variance, .000625);
    for (const metric of ['primary', 'final', 'logged']) {
        const [row] = await ui.aggregateSummariesForExportAsync(summaries, metric);
        assert.equal(row.avgScore, .875);
        assert.equal(row.repFile, 'b.json');
    }
    const card = ui.renderRolloutItem(summaries[0], 0, 1, .9, .85);
    for (const text of ['Final', '0.850', '1.000', '−0.150', '相对最高 -0.050', 'width:85%']) {
        assert.ok(card.includes(text), text);
    }
    const detail = ui.renderRewardInfo(original);
    for (const text of ['组内惩罚', '6,025', '2,130', '−0.1000', '−0.0500', '0.8500']) {
        assert.ok(detail.includes(text), text);
    }
    assert.match(ui.renderRewardInfo(other), /参与惩罚 否/);
    assert.match(ui.renderRewardInfo(other), /<td>—<\/td>/);
    assert.doesNotMatch(ui.renderRewardInfo(other), /−0\.0000/);
    assert.equal(ui.rolloutScore(original), .85);
    assert.equal(ui.rolloutPrimaryScore(original), .85);
    assert.equal(ui.rolloutLoggedFinal(original), .85);
    assert.equal(ui.rolloutPrimaryScore({ ...original, group_penalty: { final_reward: 0 } }), 0);
    assert.equal(ui.rolloutPrimaryScore({ ...original, group_penalty: { final_reward: null } }), 1);
    assert.equal(ui.renderGroupPenalty({ reward_score: 1 }), '');
    const legacy = { reward_score: .55 };
    assert.equal(ui.rolloutPrimaryScore(legacy), .55);
    assert.match(ui.renderRolloutItem(legacy, 0, 0, .55, .55), /Score<\/span>0\.550/);
    assert.equal(ui.rolloutPrimaryScore({ ...original, __sample_index: 0, group_advantage: { value: -1 } }), -1);
    const reports = await request('step-deduction-reports');
    assert.equal(reports.items[0].meta.final_reward, .85);
    fs.writeFileSync(path.join(dir, 'index.jsonl'), entries.map(x => JSON.stringify(x)).join('\n'));
    const indexed = await request('summary');
    assert.equal(indexed.fromIndex, true);
    assert.equal(indexed.summaries[0].score, .85);
    assert.deepEqual(indexed.summaries[0].group_penalty, summaries[0].group_penalty);
});

test('multiline questions retain their full text for search, copy, grouping and export', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-questions-'));
    const dir = path.join(root, 'step_1');
    fs.mkdirSync(dir);
    const header = '现有一批公司，满足以下条件（其中部分条件包含待确定的参数）：';
    const question = header + '\n  1. 营收增速\n\n  2. ' + '条件'.repeat(110) + '最后一行 EPS';
    const other = header + '\n  1. 市值上限';
    const raw = question.replace(/\n/g, '\r\n') + '\r\n---用户提问结束---\n自动附加信息';
    const item = { messages: [{ role: 'user', content: raw }], reward_score: 1 };
    const input = [item, { question: other }, { messages: [{ role: 'user', content: [
        { type: 'text', text: '图表' }, { type: 'image' }, { type: 'text', text: '多模态第二行' }
    ] }] }];
    const files = input.map((r, i) => {
        const file = i + '.json';
        fs.writeFileSync(path.join(dir, file), JSON.stringify(r));
        return file;
    });
    fs.writeFileSync(path.join(dir, '.agent_rl_viewer_summary.json'),
        JSON.stringify({ version: 15, files, summaries: [{ question: header }] }));
    const server = await startRolloutServer(root, media);
    t.after(() => { server.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
    async function request(api) {
        const res = await fetch(server.baseUrl + '/api/' + api + '?step=step_1&token=' + server.token);
        assert.equal(res.status, 200);
        return res.json();
    }
    const { summaries, fromCache } = await request('summary');
    assert.equal(fromCache, false);
    assert.deepEqual(summaries.map(s => s.question), [question, other, '图表\n多模态第二行']);
    assert.equal((await request('summary')).fromCache, true);
    assert.equal((await request('step-deduction-reports')).items[0].meta.question, question);
    const ui = viewer();
    for (const tag of ['<当前时间>', '<当前系统时间>', '<NLU(仅供参考)>', '# system-reminder']) {
        assert.equal(ui.extractQuestion(question + '\n' + tag + '自动信息'), question);
    }
    assert.equal(ui.extractQuestionFromRollout(item), question);
    assert.equal(ui.buildExportRecordFromRollout(item).user_content, question);
    ui.clusterFromSummaries(summaries);
    const match = query => Array.from(ui.getFilteredQuestionIndices(query));
    assert.equal(match(header).length, 2);
    assert.equal(match('自动附加信息').length, 0);
    assert.equal(match('市值上限').length, 1);
    const hits = match('最后一行eps');
    assert.equal(hits.length, 1);
    for (const query of ['参数）：1. 营收', '参数）：  1. 营收', '营收增速\r\n 2.', question]) {
        assert.deepEqual(match(query), hits);
    }
    assert.ok(ui.renderQuestionListItems(hits).includes(question));
    const preview = ui.renderQuestionListItems(hits, '最后一行eps');
    assert.ok(preview.includes('title="' + question + '"'));
    assert.ok(preview.includes('<mark>最后一行 EPS</mark>'));
    assert.ok(ui.renderQuestionListItems(hits, '营收增速2.').includes('<mark>营收增速\n\n  2.</mark>'));
    assert.ok(!ui.renderQuestionListItems(hits).includes('<mark>'));
    const prefix = { textContent: '第一行\n第二行\n第三行\n第四行\n第五行' };
    const mark = {
        parentElement: {
            clientHeight: 90, scrollHeight: 170, getBoundingClientRect: () => ({ bottom: 90, right: 240 })
        },
        previousElementSibling: prefix,
        getBoundingClientRect: () => ({ bottom: 110, right: 80 })
    };
    const visible = { ...mark, previousElementSibling: { textContent: '可见的原始前缀' },
        getBoundingClientRect: () => ({ bottom: 56, right: 120 }) };
    ui.revealQuestionMatches({ querySelectorAll: () => [mark, visible] });
    assert.ok(prefix.textContent.startsWith('…') && prefix.textContent.endsWith('第五行'));
    assert.equal(visible.previousElementSibling.textContent, '可见的原始前缀');
    let copied;
    ui.navigator = { clipboard: { writeText(text) { copied = text; } } };
    await ui.copyClusterQuestion(hits[0]);
    assert.equal(copied, question);
    const index = [question, other].map((q, i) => JSON.stringify({ question: q, file: files[i] }));
    fs.writeFileSync(path.join(dir, 'index.jsonl'), index.join('\n'));
    const indexed = await request('summary');
    assert.equal(indexed.fromIndex, true);
    assert.equal(ui.buildQuestionClustersFromSummaries(indexed.summaries).length, 2);
    assert.equal((await ui.aggregateSummariesForExportAsync(indexed.summaries, 'primary')).length, 2);
});
