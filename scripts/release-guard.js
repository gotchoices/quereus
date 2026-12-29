#!/usr/bin/env node

// Local pre-release confirmation gate.
//
// This project has no CI server by explicit product decision: the only safety
// net before publishing is a human running `yarn check` (lint + build +
// test:full + fork-strict) locally. `yarn release` runs this guard first so
// nobody can publish on autopilot without acknowledging that check passed.
//
// It is intentionally a *local* reminder — no network, no external gate. It
// blocks on an interactive prompt and requires the operator to type `yes`
// (anything else aborts). The old guard just printed a message and paused 5s;
// a distracted developer blew straight past it. This one cannot be blown past
// without a deliberate keystroke.
//
// It then checks that BUILTIN_SEMANTICS_EDITION was raised if a query result changed since
// the last release (docs/releasing.md, "The semantics edition").

const { execFileSync } = require('child_process');
const { readFileSync } = require('fs');
const path = require('path');
const readline = require('readline');
const { compareEditions } = require('./semantics-edition.js');

const REPO_ROOT = path.join(__dirname, '..');
const EDITION_FILE = 'packages/quereus/src/schema/derivation-stamp.ts';

const BANNER = `
================================================================================
  RELEASE GUARD

  There is no CI for this repo. The ONLY pre-publish safety net is you.

  Before continuing you must have run, on THIS commit, and seen it pass:

      yarn check     (lint + build + test:full + test:fork-strict)

  Publishing broken code cannot be undone once it hits the registry.
================================================================================
`;

function ask(question) {
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	return new Promise((resolve) => {
		rl.question(question, (answer) => {
			rl.close();
			resolve(answer);
		});
	});
}

function git(...args) {
	return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
}

function abort(message) {
	console.error(`\nRelease aborted: ${message}\n`);
	process.exit(1);
}

/** The text of `file` at `tag`, or null when the tag has no such file. */
function readAtTag(tag, file) {
	return git('ls-tree', '--name-only', tag, '--', file).trim() === '' ? null : git('show', `${tag}:${file}`);
}

/** Slugs of the tickets implemented or completed since `tag`. A ticket that still waits in `review/`
 *  counts, because its code is already in the release. Read from the history, not the folders:
 *  completed tickets are swept out after a while. */
function ticketsLandedSince(tag) {
	const added = git('log', `${tag}..HEAD`, '--no-renames', '--diff-filter=A', '--name-only', '--format=', '--', 'tickets/review', 'tickets/complete');
	const slugs = added.split('\n').filter(Boolean).map(file => path.basename(file, '.md').replace(/^\d+(\.\d+)?-/, ''));
	return [...new Set(slugs)].sort();
}

async function confirmNoResultChanged(tag) {
	const tickets = ticketsLandedSince(tag);
	console.log(`\nTickets implemented or completed since ${tag}:\n${tickets.map(slug => `  - ${slug}`).join('\n') || '  (none)'}\n`);
	const answer = await ask("Can any of these change the result of a query over the same rows? Type 'no' to continue: ");
	if (answer.trim().toLowerCase() !== 'no') {
		abort(`raise BUILTIN_SEMANTICS_EDITION in ${EDITION_FILE} and add a history line (docs/releasing.md, "The semantics edition").`);
	}
}

async function checkSemanticsEdition() {
	const tag = git('describe', '--tags', '--abbrev=0', '--match', 'v*').trim();
	const comparison = compareEditions(readAtTag(tag, EDITION_FILE), readFileSync(path.join(REPO_ROOT, EDITION_FILE), 'utf8'));
	const { status, previous = 'none', current = 'not readable' } = comparison;
	console.log(`\nBUILTIN_SEMANTICS_EDITION: ${previous} at ${tag}, ${current} now.`);
	switch (status) {
		case 'raised':
			console.log(comparison.history.map(line => `  ${line}`).join('\n') || '  (no history line: add one to the comment at the constant)');
			console.log('\nThe release notes must say: "stored views are computed again once at the first open".');
			break;
		case 'no-baseline':
			console.log(`${tag} has no readable ${EDITION_FILE}, so there is nothing to compare with.`);
			await confirmNoResultChanged(tag);
			break;
		case 'equal':
			await confirmNoResultChanged(tag);
			break;
		default:
			abort(`BUILTIN_SEMANTICS_EDITION in ${EDITION_FILE} is ${status}.`);
	}
}

async function main() {
	process.stdout.write(BANNER);

	// If stdin is not a TTY we cannot get a genuine human confirmation, so refuse
	// rather than silently proceeding (which would defeat the whole guard).
	if (!process.stdin.isTTY) {
		console.error('\nRelease aborted: no interactive terminal to confirm `yarn check` was run.');
		console.error('Run `yarn release` from an interactive shell.\n');
		process.exit(1);
	}

	const answer = await ask("Did `yarn check` pass on this commit? Type 'yes' to publish: ");

	if (answer.trim().toLowerCase() !== 'yes') {
		console.error('\nRelease aborted. Run `yarn check`, then `yarn release` again.\n');
		process.exit(1);
	}

	await checkSemanticsEdition();

	console.log('\nConfirmed. Proceeding with release.\n');
}

main().catch((error) => {
	console.error('Release guard failed:', error);
	process.exit(1);
});
