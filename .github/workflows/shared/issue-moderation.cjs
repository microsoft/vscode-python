// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const marker = '<!-- gh-aw-workflow-id: issue-moderation -->';
const triageEvents = new Set([
    'labeled', 'unlabeled', 'assigned', 'unassigned', 'reopened', 'closed', 'locked', 'unlocked', 'renamed',
    'milestoned', 'demilestoned', 'pinned', 'unpinned', 'added_to_project', 'removed_from_project',
    'moved_columns_in_project', 'connected', 'disconnected', 'marked_as_duplicate', 'unmarked_as_duplicate',
    // A transfer fires `issues.opened` in the destination repository; a person moving the issue is triage.
    'transferred',
]);
const replyKinds = ['unrelated', 'needs-info'];

function isHuman(actor) {
    return actor?.type !== 'Bot';
}

function getTarget(context, issueNumber) {
    const number = issueNumber ?? context.payload.issue?.number ?? context.payload.inputs?.issue_number;
    if (!/^[1-9]\d*$/.test(String(number)) || !Number.isSafeInteger(Number(number))) {
        throw new Error('A positive issue number is required.');
    }
    if (context.payload.issue && context.payload.issue.number !== Number(number)) {
        throw new Error('The requested issue does not match the triggering issue.');
    }
    return { ...context.repo, issue_number: Number(number) };
}

/**
 * Prepare content-only input for an independent review. Bot metadata is neither
 * classification evidence nor an eligibility gate. Human triage/discussion,
 * closed/locked issues, and this workflow's previous responses take precedence.
 * The fingerprint binds the live report across inference and publication.
 */
async function inspectIssue({ github, context, issueNumber, ownCommentId }) {
    const target = getTarget(context, issueNumber);
    const skip = (reason) => ({ target, reason });
    if (context.eventName === 'issues' && context.payload.action !== 'opened') {
        return skip('Only newly opened issues are automatically reviewed.');
    }
    const { data: issue } = await github.rest.issues.get(target);
    if (issue.pull_request || issue.state !== 'open' || issue.locked) {
        return skip('The target is not an open, unlocked issue.');
    }
    const opening = context.eventName === 'issues' ? context.payload.issue : undefined;
    if (opening && (issue.title !== opening.title || (issue.body ?? '') !== (opening.body ?? ''))) {
        return skip('The report changed after opening; leave the updated report for normal triage.');
    }
    const events = await github.paginate(github.rest.issues.listEventsForTimeline, { ...target, per_page: 100 });
    const labelEvents = (name) =>
        events.filter((event) => ['labeled', 'unlabeled'].includes(event.event) && event.label?.name === name);
    // Only the opening payload proves creation-time labels; manual runs must not guess from timestamps.
    const initialLabelNames = new Set((opening?.labels ?? []).map((label) => label.name));
    const initialEvents = new Set();
    for (const name of initialLabelNames) {
        const history = labelEvents(name);
        if (history[0]?.event === 'labeled') initialEvents.add(history[0]);
    }
    for (const label of issue.labels) {
        const event = labelEvents(label.name).at(-1);
        if (!event || (isHuman(event.actor) && !initialEvents.has(event))) {
            return skip('A human-owned or unverifiable triage label is present.');
        }
    }
    for (const assignee of issue.assignees) {
        const event = events.findLast((entry) => entry.event === 'assigned' && entry.assignee?.login === assignee.login);
        if (!event || isHuman(event.actor)) {
            return skip('A human has assigned the issue.');
        }
    }
    if (
        events.some(
            (event) =>
                triageEvents.has(event.event) &&
                isHuman(event.actor) &&
                !initialEvents.has(event),
        )
    ) {
        return skip('A human has already changed triage or issue state.');
    }
    const comments = (await github.paginate(github.rest.issues.listComments, { ...target, per_page: 100 })).filter(
        (comment) => ownCommentId === undefined || comment.id !== ownCommentId,
    );
    if (comments.some((comment) => isHuman(comment.user))) {
        return skip('Human discussion already exists; leave the issue for normal triage.');
    }
    if (
        comments.some(
            (comment) => comment.user?.login === 'github-actions[bot]' && (comment.body ?? '').includes(marker),
        )
    ) {
        return skip('This workflow has already responded to the issue.');
    }
    const report = { title: issue.title, description: issue.body ?? '' };
    const snapshot = createHash('sha256').update(JSON.stringify({ target, report })).digest('hex');
    return { target, report, snapshot };
}

/**
 * Apply one independent content classification to the selected issue only.
 * Useful/uncertain reports cause no writes. Missing details get a fixed request
 * and local info-needed; only clear unrelated content gets a polite closure.
 * `replies` holds the repository's fixed `unrelated` and `needs-info` texts from
 * its reviewed workflow; model output never supplies text, labels, or targets.
 * Central labels and assignments are preserved. Staged mode performs no writes.
 */
async function applyModeration({ github, context, issueNumber, output, snapshot, replies, staged = false }) {
    if (!replyKinds.every((kind) => typeof replies?.[kind] === 'string' && replies[kind].trim())) {
        throw new Error('Fixed unrelated and needs-info replies are required.');
    }
    const items = Array.isArray(output?.items) ? output.items.filter((item) => item?.type === 'moderation_action') : [];
    if (items.length !== 1 || !['unrelated', 'needs-info', 'relevant'].includes(items[0].classification)) {
        throw new Error('Exactly one valid moderation classification is required.');
    }
    if (typeof snapshot !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot)) {
        throw new Error('A trusted pre-inference issue snapshot is required.');
    }
    let ownCommentId;
    const check = async () => {
        const current = await inspectIssue({ github, context, issueNumber, ownCommentId });
        if (!current.reason && current.snapshot !== snapshot) {
            current.reason = 'The report changed during review.';
        }
        return current;
    };
    const current = await check();
    if (current.reason) return { status: 'skipped', reason: current.reason };
    const classification = items[0].classification;
    if (classification === 'relevant') {
        return { status: 'skipped', reason: 'The report is useful or uncertain; no changes were made.' };
    }
    const action = classification === 'unrelated'
        ? 'Reply politely and close as not planned.'
        : 'Request information, add info-needed, and leave the issue open.';
    const runUrl = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
    const body = [
        replies[classification],
        '',
        `_Automated issue moderation (${classification}). [Workflow run](${runUrl})._`,
        '',
        marker,
    ].join('\n');
    if (staged) return { status: 'skipped', reason: `Staged preview: ${action}`, body };
    const { data: comment } = await github.rest.issues.createComment({ ...current.target, body });
    ownCommentId = comment.id;
    const fresh = await check();
    if (fresh.reason) {
        return { status: 'skipped', reason: `A reply was posted; further actions were skipped: ${fresh.reason}` };
    }
    if (classification === 'needs-info') {
        await github.rest.issues.addLabels({ ...current.target, labels: ['info-needed'] });
    } else {
        await github.rest.issues.update({ ...current.target, state: 'closed', state_reason: 'not_planned' });
    }
    return { status: 'success', reason: action, url: comment.html_url };
}

function indentationWidth(prefix) {
    let width = 0;
    for (const character of prefix) width += character === '\t' ? 4 - width % 4 : 1;
    return width;
}

function comparableDescription(body) {
    // Ignore prose blank lines without erasing indentation or blank lines within code.
    const lines = [];
    const listIndents = [];
    let emptyListItem = false;
    let fence;
    let indented = false;
    let blankLines = [];
    let hasCode = false;
    for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
        if (fence) {
            lines.push(line);
            const closing = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/.exec(line);
            if (closing && indentationWidth(closing[1]) <= fence.indent + 3 &&
                closing[2][0] === fence.marker[0] && closing[2].length >= fence.marker.length) fence = undefined;
            continue;
        }
        if (!line.trim()) {
            if (emptyListItem) listIndents.pop();
            emptyListItem = false;
            if (indented) blankLines.push(line);
            continue;
        }
        const prefix = /^([ \t]*)(?:([-+*]|\d{1,9}[.)])([ \t]+|$))?/.exec(line);
        const indent = indentationWidth(prefix[1]);
        while (listIndents.length && indent < listIndents.at(-1)) listIndents.pop();
        let containerIndent = listIndents.at(-1) ?? 0;
        const listItem = Boolean(prefix[2]) && indent - containerIndent < 4;
        let contentIndent = indent;
        let content = line.slice(prefix[1].length);
        if (listItem) {
            contentIndent = indentationWidth(prefix[0]);
            const markerEnd = indent + prefix[2].length;
            const padding = contentIndent - markerEnd;
            containerIndent = markerEnd + (padding >= 1 && padding <= 4 ? padding : 1);
            listIndents.push(containerIndent);
            content = line.slice(prefix[0].length);
        }
        emptyListItem = listItem && content.length === 0;
        // The list container's indentation is prose, not the four extra columns required for code.
        const codeLine = contentIndent - containerIndent >= 4;
        if (codeLine && indented && !listItem) lines.push(...blankLines);
        blankLines = [];
        indented = codeLine;
        const opening = !indented && /^(`{3,}|~{3,})(.*)$/.exec(content);
        if (opening && (opening[1][0] === '~' || !opening[2].includes('`'))) {
            fence = { marker: opening[1], indent: containerIndent };
        }
        hasCode ||= indented || Boolean(fence);
        lines.push(line);
    }
    const text = lines.join('\n');
    return hasCode ? text : text.trim();
}

async function acknowledgeDescriptionEdit({ github, context, body }) {
    const { issue: edited, sender, changes } = context.payload;
    const skip = (reason) => ({ status: 'skipped', reason });
    const target = getTarget(context);
    const { data: issue } = await github.rest.issues.get(target);
    if (issue.pull_request || issue.state !== 'open' || issue.locked || issue.user?.id !== sender.id ||
        issue.body !== body || !issue.labels.some((label) => label.name === 'info-needed')) {
        return skip('The response is stale or the issue is not awaiting information.');
    }
    const editedAt = Date.parse(edited.updated_at);
    // Title-only webhooks can include changes.body.from = ""; bind both bodies to real edit history.
    const { repository } = await github.graphql(`
        query($owner: String!, $name: String!, $number: Int!) {
            repository(owner: $owner, name: $name) {
                issue(number: $number) {
                    body
                    userContentEdits(first: 2) {
                        nodes { diff editedAt deletedAt editor { ... on User { databaseId } } }
                    }
                }
            }
        }
    `, { owner: target.owner, name: target.repo, number: target.issue_number });
    const description = repository?.issue;
    const [latest, previous] = description?.userContentEdits?.nodes ?? [];
    // An undeleted empty body has a null diff; deleted revisions must still defer cleanup.
    const previousBody = previous?.deletedAt === null && previous.diff === null ? '' : previous?.diff;
    const responseAt = Date.parse(latest?.editedAt);
    if (!Number.isFinite(editedAt) || !Number.isFinite(responseAt) || responseAt > editedAt ||
        description?.body !== body || latest?.diff !== body || latest?.editor?.databaseId !== sender.id ||
        latest?.deletedAt !== null || previous?.deletedAt !== null ||
        typeof previousBody !== 'string' || previousBody !== (changes.body.from ?? '') ||
        comparableDescription(body) === comparableDescription(previousBody)) {
        return skip('A matching description edit could not be verified.');
    }
    const events = await github.paginate(github.rest.issues.listEventsForTimeline, { ...target, per_page: 100 });
    const label = events.findLast((event) =>
        ['labeled', 'unlabeled'].includes(event.event) && event.label?.name === 'info-needed');
    const labeledAt = Date.parse(label?.created_at);
    if (!Number.isFinite(editedAt) || !Number.isFinite(labeledAt) ||
        label.event !== 'labeled' || labeledAt >= responseAt) {
        return skip('The information request does not verifiably precede this response.');
    }
    if (events.some((event) => {
        const time = Date.parse(event.created_at);
        // GitHub can emit separate edited payloads for one title/body update.
        const sameEditRename = event.event === 'renamed' && event.actor?.id === sender.id &&
            time === editedAt && event.rename?.to === edited.title &&
            (!changes.title || event.rename?.from === changes.title.from);
        return (triageEvents.has(event.event) || event.event === 'commented') && !sameEditRename &&
            isHuman(event.actor ?? event.user) && (!Number.isFinite(time) || time >= responseAt);
    })) {
        return skip('Newer human activity takes precedence over this queued response.');
    }
    const { data: fresh } = await github.rest.issues.get(target);
    if (fresh.updated_at !== issue.updated_at || fresh.body !== body || fresh.state !== 'open' || fresh.locked ||
        !fresh.labels.some((entry) => entry.name === 'info-needed')) {
        return skip('The issue changed while checking the response.');
    }
    await github.rest.issues.removeLabel({ ...target, name: 'info-needed' });
    return { status: 'success', reason: 'The issue author updated the description; local info-needed was removed.' };
}

/**
 * Acknowledge a meaningful description response by the issue author, without AI,
 * reopening, or comments. Preserve code whitespace and stale/newer human decisions.
 * Log and retry transient GitHub failures at most twice, rechecking all live guards.
 * core supplies workflow warnings; wait allows the bounded backoff to be tested.
 */
async function clearInfoNeededOnEdit({ github, context, core, wait = delay }) {
    const { issue: edited, sender, changes } = context.payload;
    const skip = (reason) => ({ status: 'skipped', reason });
    if (context.eventName !== 'issues' || context.payload.action !== 'edited' || !changes?.body) {
        return skip('Only issue-description edits can acknowledge an information response.');
    }
    if (!Number.isSafeInteger(sender?.id) || sender.id !== edited?.user?.id || sender.type !== 'User') {
        return skip('Only the issue author can acknowledge an information response by editing.');
    }
    const body = edited.body ?? '';
    if (!body.trim() || comparableDescription(body) === comparableDescription(changes.body.from ?? '')) {
        return skip('The description has no nonempty content change.');
    }
    for (let attempt = 0; ; attempt++) {
        try {
            return await acknowledgeDescriptionEdit({ github, context, body });
        } catch (error) {
            if (attempt === 2 || ![500, 502, 503, 504].includes(error.status)) throw error;
            core.warning(`GitHub HTTP ${error.status}; rechecking description cleanup before attempt ${attempt + 2} of 3.`);
            await wait(1000 * (2 ** attempt));
        }
    }
}

async function acknowledgeAuthorComment({ github, context, comment }) {
    const target = getTarget(context);
    const skip = (reason) => ({ status: 'skipped', reason });
    const { data: issue } = await github.rest.issues.get(target);
    if (issue.pull_request || issue.state !== 'open' || issue.locked || issue.user?.id !== comment.user.id ||
        !issue.labels.some((label) => label.name === 'info-needed')) {
        return skip('The issue is not awaiting information from this author.');
    }
    const commentedAt = Date.parse(comment.created_at);
    const events = await github.paginate(github.rest.issues.listEventsForTimeline, { ...target, per_page: 100 });
    const label = events.findLast((event) =>
        ['labeled', 'unlabeled'].includes(event.event) && event.label?.name === 'info-needed');
    const labeledAt = Date.parse(label?.created_at);
    if (!Number.isFinite(commentedAt) || !Number.isFinite(labeledAt) ||
        label.event !== 'labeled' || labeledAt >= commentedAt) {
        return skip('The information request does not verifiably precede this response.');
    }
    const { data: fresh } = await github.rest.issues.get(target);
    if (fresh.updated_at !== issue.updated_at || fresh.pull_request || fresh.state !== 'open' || fresh.locked ||
        fresh.user?.id !== comment.user.id || !fresh.labels.some((entry) => entry.name === 'info-needed')) {
        return skip('The issue changed while checking the response.');
    }
    try {
        await github.rest.issues.removeLabel({ ...target, name: 'info-needed' });
    } catch (error) {
        if (error.status !== 404) throw error;
        const { data: after } = await github.rest.issues.get(target);
        if (after.labels.some((entry) => entry.name === 'info-needed')) throw error;
        return skip('Local info-needed was already removed.');
    }
    return { status: 'success', reason: 'The issue author replied; local info-needed was removed.' };
}

/**
 * Acknowledge a new comment by the human issue author without AI, another
 * comment, state changes, or touching labels other than exact `info-needed`.
 * A newer information request wins. Transient retries recheck all live guards.
 */
async function clearInfoNeededOnComment({ github, context, core, wait = delay }) {
    const { issue, comment, sender } = context.payload;
    const skip = (reason) => ({ status: 'skipped', reason });
    if (context.eventName !== 'issue_comment' || context.payload.action !== 'created' || issue?.pull_request) {
        return skip('Only new issue comments can acknowledge an information response.');
    }
    if (!Number.isSafeInteger(comment?.id) || !Number.isSafeInteger(comment?.user?.id) ||
        comment.user.type !== 'User' || sender?.id !== comment.user.id || sender.type !== 'User' ||
        comment.user.id !== issue?.user?.id || issue.state !== 'open') {
        return skip('Only the human issue author can acknowledge an information response by commenting.');
    }
    for (let attempt = 0; ; attempt++) {
        try {
            return await acknowledgeAuthorComment({ github, context, comment });
        } catch (error) {
            if (attempt === 2 || ![500, 502, 503, 504].includes(error.status)) throw error;
            core.warning(`GitHub HTTP ${error.status}; rechecking comment cleanup before attempt ${attempt + 2} of 3.`);
            await wait(1000 * (2 ** attempt));
        }
    }
}

module.exports = { inspectIssue, applyModeration, clearInfoNeededOnEdit, clearInfoNeededOnComment };
