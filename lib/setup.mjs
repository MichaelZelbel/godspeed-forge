import { homedir } from 'node:os';
import { basename, isAbsolute, join, normalize, resolve } from 'node:path';
import { findSignedInAgent } from './agent.mjs';
import {
  anyAppFileDenied, anyAppFileUnreadable, APP_RECORD, AdoptedAppProblem, AppSetupStop, AppStepError, adoptApps, checkApps, createApps, discardPending,
  pendingRecord, readAppState, savedApps, unreadableAppStop
} from './github-apps.mjs';
import { BROWSER_PROOF } from '../driver/world.mjs';
import { holdSetup } from './setup-lock.mjs';
import { constants, files } from './files.mjs';
import { readSavedFile, startFileAfresh } from './saved-files.mjs';
import { ARCHON_CACHE, ARCHON_REVISION, ARCHON_SOURCE, FACTORY_REPOSITORY, FACTORY_REVISION } from './constants.mjs';
import {
  abandonSaves, credentialPath, installDefaults, readConfig, releaseCostMessage, projectStatePath,
  removeStaleTemporaries, writePrivateJson, DEFAULT_BROWSER
} from './config.mjs';

const NO_SIGNED_IN_AGENT_MESSAGE = 'Setup stopped because neither Claude Code nor Codex is signed in. Sign in to one of them before trying setup again.';
const DOWNLOAD_MESSAGES = {
  unreachable: 'Setup stopped because it could not download the build tools from GitHub. Restore this server\'s access to GitHub before trying setup again.',
  revision: 'Setup stopped because it could not download the build tools: GitHub no longer has the version of them that this Forge needs. Install the latest version of the Forge on this server before trying setup again.'
};
// git's words when GitHub was reached but does not have the pinned revision.
const REVISION_MISSING = /not our ref|couldn't find remote ref|unadvertised object|no such remote ref/i;
const INITIALIZATION_MESSAGE = 'Setup stopped because the build tools it downloaded could not prepare the project on this server. Install the latest version of the Forge on this server before trying setup again.';
// A saved file the file system will not let setup read (permissions, or a failure reading it) is not one setup can
// treat as damaged: it may hold what setup needs, so setup stops before changing anything and does not replace it.
const DENIED_MESSAGE = repository => `Setup stopped because this server would not let setup read one of the files it keeps for ${repository}. Let setup read the files in the folder where the Forge keeps its settings and in the project folder for ${repository}, then try setup again.`;
const SETTINGS_DENIED_MESSAGE = 'Setup stopped because this server would not let setup read the Forge\'s settings file. Let setup read the folder where the Forge keeps its settings, then try setup again.';
const SETTINGS_MESSAGE = 'Setup stopped because it could not save its settings on this server. Let setup write to the folder where the Forge keeps its settings before trying setup again.';
// The project's state folder cannot be written, before this run makes anything (#87). When an earlier run kept an
// App, the kept-Apps line names it and the stop does not say nothing was created.
const PROGRESS_MESSAGES = {
  nothingMade: 'Setup stopped because it could not save its progress on this server, so nothing was created. Let setup write to the folder where the Forge keeps its settings before trying setup again.',
  appsKept: 'Setup stopped because it could not save its progress on this server. Let setup write to the folder where the Forge keeps its settings before trying setup again.'
};
// What the owner can ask setup to start afresh (godspeed-forge setup owner/repository --start-afresh <part>): per
// part, the words a stop names it by ("Ask me to start <words> afresh", which the forge skill maps back to
// the part) and, for the App parts, the App files it replaces: details are the App's saved details, pending its
// record of connecting the App.
export const AFRESH_PARTS = Object.freeze({
  settings: { words: 'the Forge\'s settings' },
  mission: { words: 'the project\'s mission file' },
  'app-list': { words: 'setup\'s list of GitHub Apps' },
  answers: { words: 'the answers setup saved on this server' },
  progress: { words: 'the record that setup finished' },
  download: { words: 'the record of the download setup replaces' },
  'builder-app': { words: 'the builder App\'s saved details', appFiles: [['builder', 'details']] },
  'release-app': { words: 'the release App\'s saved details', appFiles: [['release', 'details']] },
  'both-apps': { words: 'the saved details of both Apps', appFiles: [['builder', 'details'], ['release', 'details']] },
  'builder-connection': { words: 'connecting the builder App', appFiles: [['builder', 'pending']] },
  'release-connection': { words: 'connecting the release App', appFiles: [['release', 'pending']] }
});
export const START_AFRESH_PARTS = Object.freeze(Object.keys(AFRESH_PARTS));
const startAfreshWords = part => `start ${AFRESH_PARTS[part].words} afresh`;
// A saved file setup cannot read (see readSavedFile) and cannot do without. Each names the file in plain words and
// asks the owner to have setup start that file afresh, which replaces only that file.
const UNREADABLE_MESSAGES = {
  settings: `Setup stopped because the Forge's settings file on this server cannot be read. Ask me to ${startAfreshWords('settings')}, and setup replaces only that file with the default settings.`,
  mission: repository => `Setup stopped because the project's mission file in the project folder for ${repository} on this server cannot be read. Ask me to ${startAfreshWords('mission')}, and setup replaces only that file with a new one holding your answers to the mission questions.`
};
// The App files setup cannot read and cannot do without, by the reason of their stop: what the stop calls the file,
// the part that starts it afresh, and what setup then does.
const UNREADABLE_APP_FILES = {
  'list-unreadable': (kind, repository) => ({
    file: `the list of GitHub Apps that setup keeps in the project folder for ${repository} on this server`, part: 'app-list',
    then: 'replaces only that list'
  }),
  'details-unreadable': (kind, repository) => (kind
    ? { file: `the saved details of the ${kind} App for ${repository} on this server`, part: `${kind}-app`, then: `replaces only unreadable copies of those details it can access and then says what else the ${kind} App needs` }
    : { file: `the saved details of the builder and release Apps for ${repository} on this server`, part: 'both-apps', then: 'replaces only unreadable copies of those details it can access and then says what else the Apps need' }),
  'pending-unreadable': (kind, repository) => ({
    file: `setup's record of connecting the ${kind} App for ${repository} on this server`, part: `${kind}-connection`,
    then: 'replaces only that record and opens the GitHub page for that App again'
  })
};
// The saved files of setup's own progress and answers, which setup cannot read: it stops once and names the file.
const SAVED_FILES = [
  ['answers', 'missionAnswers', 'the answers to the mission questions that setup saved'],
  ['progress', 'registration', 'the record that setup finished'],
  ['download', 'downloadMarker', 'the record of the download setup replaces']
];
const savedFileStop = (part, file, repository) => new SetupStop(
  `Setup stopped because ${file} for ${repository} on this server cannot be read. Ask me to ${startAfreshWords(part)}, and setup replaces only that file and goes on.`,
  'unreadable-saved-file');
const CHECKOUT_MESSAGES = {
  refused: repository => `Setup stopped because GitHub did not let this server download ${repository}: either it does not exist or this server's GitHub sign-in cannot reach it. Check the repository name, or give this server's GitHub sign-in access to ${repository}, before trying setup again.`,
  download: repository => `Setup stopped because ${repository} could not be downloaded from GitHub. Restore this server's access to GitHub before trying setup again.`,
  notCopy: repository => `Setup stopped because the project folder for ${repository} on this server already exists but does not hold a copy of a repository. Move that folder elsewhere before trying setup again.`,
  otherRepository: repository => `Setup stopped because the project folder for ${repository} on this server holds a copy of a different repository. Move that folder elsewhere before trying setup again.`,
  unknownOrigin: repository => `Setup stopped because the project folder for ${repository} on this server holds a copy that setup cannot match to ${repository} on GitHub. Move that folder elsewhere before trying setup again.`
};
// What gh prints when GitHub answers that the repository is missing or this server's sign-in cannot reach it.
const REPOSITORY_REFUSED = /Could not resolve to a Repository|HTTP 40[134]|gh auth login/i;
const GITHUB_UNREACHED_MESSAGE = 'Setup stopped because it could not reach GitHub to open the page for creating its Apps, so no GitHub page was shown. Check this server\'s connection to GitHub, then try setup again.';
const GITHUB_CONNECTION_MESSAGE = 'Setup stopped because the GitHub connection was not completed. Complete the GitHub page before trying setup again.';
const CREDENTIAL_LOCATION_MESSAGE = 'Setup stopped because this server would not let it save the GitHub App keys in its private folder. Allow setup to write to that folder before trying setup again.';
const SETUP_RUNNING_MESSAGE = repository => `Setup stopped because another setup for ${repository} is already running on this server. Finish that one first: complete the GitHub page or answer the question it is waiting on.`;
const APP_STEP_MESSAGES = {
  page: kind => `Setup stopped because the GitHub page for creating its ${kind} App was left unfinished, so GitHub did not hand that App over. Try setup again, finish creating the ${kind} App on the GitHub page it opens, and paste the address your browser shows afterwards.`,
  credentials: () => 'Setup stopped because it could not save the details of the GitHub App it just created on this server. Let setup write to the credentials folder in the Forge\'s private state folder before trying setup again.'
};
const MISSION_ANSWERS_NOT_SAVED_MESSAGE = 'Setup stopped because it could not save your answers to the mission questions on this server, so they were not kept. Let setup write to the folder where the Forge keeps its settings, then try setup again; it asks those questions again.';
// One answer was already saved (earlier in this run or in an earlier run) and only the other could not be: the
// stop names the one that was not kept, which is the only question the next run asks (#84).
const MISSION_ANSWER_NOT_SAVED_MESSAGES = {
  users: 'Setup stopped because it could not save your answer to \'Who uses it?\' on this server, so only that answer was not kept. Let setup write to the folder where the Forge keeps its settings, then try setup again; it asks that question again.',
  purpose: 'Setup stopped because it could not save your answer to \'What is this software for?\' on this server, so only that answer was not kept. Let setup write to the folder where the Forge keeps its settings, then try setup again; it asks that question again.'
};
const MISSION_ANSWERS_MESSAGE = 'Setup stopped because both mission questions need an answer: what the software is for and who uses it. Try setup again and answer both.';
const MISSION_FILE_MESSAGES = {
  read: repository => `Setup stopped because it could not read the project's mission in the project folder for ${repository} on this server, so it could not add your answers to the mission questions there. Let setup read and write the files in that project folder, then try setup again.`,
  write: repository => `Setup stopped because it could not save your answers to the mission questions in the project folder for ${repository} on this server. Let setup read and write the files in that project folder, then try setup again.`
};
const MISSION_HEADING = '## Project mission';
// The chat's setup shows a draft of the two answers before anything is saved (options.draftMission).
export const DRAFT_MESSAGES = {
  shown: ({ purpose, users }) => ['Here is what I read from the project.', purpose && `What it is for: ${purpose}`, users && `Who uses it: ${users}`].filter(Boolean).join('\n'),
  question: 'Say yes to use this, or say no and I will ask you.'
};
// The last sentence of a finished setup: what the owner says in the chat next. A new factory has nothing to build until a
// release is planned, so planning comes first; name is the repository's own name, as the chat knows the project.
export const readySentence = repository => `When you are ready, say "plan release ${repository.split('/')[1]}" in your chat, then "run one lap" to watch the first change being made, then "turn on automatic work".`;
const FACTORY_SETTINGS = '.factory/consumer.json';
// Written inside the checkout's .git folder (which git never commits, as with the Apps' list) before the Forge first runs
// the factory's installer in a project, so a project the Forge began setting up is never taken for a factory its owner
// installed, also when the Forge's own records were lost.
const FORGE_INSTALL_FILE = '.git/godspeed-forge-install.json';
const ADOPTION_MESSAGES = {
  found: repository => `Found the factory already installed in ${repository}, so setup adopted it and changed nothing in it.`,
  kept: 'Kept as they are: the project mission, the journeys, the factory\'s settings, its schedule and its timers.',
  apps: ({ builder, release }) => `Using your GitHub Apps ${builder} and ${release}.`,
  revisionDiffers: (installed, pinned) => `The factory installed here runs on build tools ${installed.slice(0, 7)} and this Forge expects ${pinned.slice(0, 7)}; setup left it as it is.`,
  revisionUnknown: 'Setup could not tell which version of the build tools the installed factory runs on and left it as it is.',
  done: (repository, ready) => `Setup is complete for ${repository}. Your factory keeps running as it is. ${ready}`
};
const BUILD_TOOLS_MISSING_MESSAGE = repository => `Setup stopped because the build tools setup installed in the project folder for ${repository} on this server are missing. Try setup again, which installs them again.`;
const PROJECT_FOLDER_UNREADABLE_MESSAGE = repository => `Setup stopped because it could not look in the project folder for ${repository} on this server. Let setup read that folder before trying setup again.`;
const REPLACE_DOWNLOAD_FILE = 'replace-build-tools.json';
const FINAL_CHECK_FOUND = 'Setup stopped because the final check found that';
const FINAL_CHECK_GUARD = 'the guard keeping your project\'s hidden test scenarios away from the coding agent';
const FINAL_CHECK_MESSAGES = {
  pythonCommand: `${FINAL_CHECK_FOUND} ${FINAL_CHECK_GUARD} does not work on this server, because the python command there does not run Python 3. Install the python-is-python3 package on this server before trying setup again.`,
  guardOpen: `${FINAL_CHECK_FOUND} ${FINAL_CHECK_GUARD} lets the coding agent read those scenarios on this server. Try setup again, which reinstalls the guard.`,
  guardMissing: `${FINAL_CHECK_FOUND} ${FINAL_CHECK_GUARD} is not fully installed in the project. Try setup again, which installs it.`,
  noBash: `${FINAL_CHECK_FOUND} the bash shell is not installed on this server. Install bash before trying setup again.`,
  settings: `${FINAL_CHECK_FOUND} the project's record of which build tools to use is missing or damaged. Try setup again, which writes that record again.`,
  sourceDamaged: `${FINAL_CHECK_FOUND} the copy of the build tools that setup downloaded to this server is incomplete or has been changed. Try setup again, which replaces it with a fresh download.`,
  pinIncomplete: `${FINAL_CHECK_FOUND} the version of the build tools this Forge installs is missing parts that automatic work needs. Install the latest version of the Forge on this server before trying setup again.`,
  programMissing: program => `${FINAL_CHECK_FOUND} the ${program} program the build tools need is not installed on this server. Install ${program} before trying setup again.`,
  sourceMissing: `${FINAL_CHECK_FOUND} the copy of the build tools that setup downloaded to this server is missing or damaged. Try setup again, which downloads it again.`,
  toolsFail: `${FINAL_CHECK_FOUND} the build tools fail when they run on this server. Try setup again, which replaces them with a fresh download.`,
  timeout: `${FINAL_CHECK_FOUND} the build tools did not answer in time. Try setup again.`,
  pythonTooOld: `${FINAL_CHECK_FOUND} the Python on this server is too old to run the build tools. Install Python 3.9 or newer before trying setup again.`
};
const FINAL_CHECK_MESSAGE = 'Setup stopped because the final check could not confirm that the build tools setup installed on this server work. Try setup again.';
const REGISTRATION_MESSAGE = 'Setup stopped because it could not record on this server that setup finished. Let setup write to the folder where the Forge keeps its settings before trying setup again.';
const INPUT_CLOSED_MESSAGE = 'Setup stopped because the place it was reading your answers from closed before you answered. Try setup again and answer each question it asks.';
const REPOSITORY_NAME_MESSAGE = 'Setup stopped because the repository name is not in the form owner/repository. Try setup again with a name in that form.';
const SETTINGS_SECRET_MESSAGE = field => `Setup stopped because the Forge's settings file on this server contains ${field}, which must never be kept there. Remove ${field} from config.json in the folder where the Forge keeps its settings before trying setup again.`;
// The stop for any failure no step has named: the owner never sees the failure's own text.
export const UNEXPECTED_MESSAGE = 'Setup stopped because of a problem on this server that setup could not identify. Try setup again.';

// The line before a stop for the Apps whose details this server holds, or null when it holds none.
// It says only that setup kept their details: the owner may have deleted an App on GitHub since, and the next
// run checks whether each App is still there before it uses it.
function appsKeptMessage({ builder, release }) {
  if (builder && release) {
    return `Setup kept the details of your two GitHub Apps for this repository, "${builder}" and "${release}", on this server. Trying setup again checks whether they are still on your GitHub account and uses each one that is, instead of creating a new one.`;
  }
  const name = builder ?? release;
  if (!name) return null;
  return `Setup kept the details of your GitHub App "${name}" for this repository on this server. Trying setup again checks whether it is still on your GitHub account and uses it if it is, instead of creating a new one.`;
}

export class ReportedSetupError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'ReportedSetupError';
  }
}

// What setup says when a signal ends it, and the exit code a shell gives a command the signal ended.
const SIGNAL_STOPS = {
  SIGINT: { code: 130, message: 'Setup stopped because it was interrupted; try setup again to pick up from what it had already done.', why: 'it was interrupted' },
  SIGTERM: { code: 143, message: 'Setup stopped because this server told it to stop; try setup again to pick up from what it had already done.', why: 'this server told it to stop' }
};

// The stop sentence for a signal. Once an App's GitHub page was shown, GitHub may have created that App, and
// what the next run does depends on its pending record: with keys saved it stores them, with a code saved it
// tries to finish the App, with neither it opens the page again, and a record it cannot read means GitHub may
// have made an App setup cannot finish, to be deleted. The sentence says which.
async function signalStopMessage(signal, shownPage, repository) {
  const { message, why } = SIGNAL_STOPS[signal];
  if (!shownPage) return message;
  const { kind, pendingPath } = shownPage;
  const saved = await pendingRecord(pendingPath);
  const pending = saved.value;
  if (saved.state === 'missing' || pending?.credentials) return message;
  const start = `Setup stopped because ${why} before it finished connecting the ${kind} App`;
  if (saved.state === 'unreadable') {
    return `${start}; if GitHub created a ${kind} App for ${repository}, delete it in your GitHub App settings before you try setup again, as the next setup will ask you to.`;
  }
  if (pending.code) {
    return `${start}; try setup again and it will try to finish this App, and if GitHub no longer accepts it, setup will say what to do.`;
  }
  return `${start}; try setup again, which opens the GitHub page for the ${kind} App again, and if you had already finished that page, delete the ${kind} App it made for ${repository} in your GitHub App settings first.`;
}

// Setup ended by a signal (SIGINT or SIGTERM); exitCode is the code the command exits with.
export class SetupInterrupted extends ReportedSetupError {
  constructor(signal) {
    super('interrupted');
    this.name = 'SetupInterrupted';
    this.signal = signal;
    this.exitCode = SIGNAL_STOPS[signal].code;
  }
}

// A stop a step names: message is the one sentence the owner reads, reason the ReportedSetupError's message.
// The sign-in and factory steps (lib/signin.mjs, lib/factory-setup.mjs) stop with it too.
export class SetupStop extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'SetupStop';
    this.reason = reason;
  }
}

// The place setup reads the owner's answers from closed before an answer came.
export class InputClosed extends Error {
  constructor() {
    super('The input closed before an answer was given.');
    this.name = 'InputClosed';
  }
}

// Answers read from a readline/promises interface. Its pending question never settles when the input ends,
// so each question also ends when the interface closes. A question shown on the interface's output and still
// open when the input closes or a signal stops setup is ended with one line break, once, so the stop that
// follows starts on a line of its own. endOpenQuestion says whether it wrote that break.
// Lines that arrive while no question waits, as answers piped in all at once do, are kept and answer the next
// questions in order. Every question is printed before its answer is read, also once the input has closed, and
// an answer that the input did not echo (piped, not typed at a terminal) ends the question's line (#99).
// secretQuestion(text) asks the same way, but nothing typed in answer is shown at a terminal: the question is written,
// the typed characters are not, and the answer's line is ended once it is given. The answer is kept out of the
// terminal's history too (a sign-in code).
export function answersFrom(readline) {
  let closed = false;
  let open = 0;
  let lineEnded = false;
  const waiting = [];
  // Set while a secret question drops what readline echoes; ending the question (input closed, a signal) shows
  // output again first, so the stop sentence that follows is seen.
  let restoreOutput = null;
  readline.on('line', line => { waiting.push(line); });
  const endOpenQuestion = () => {
    restoreOutput?.();
    if (open === 0 || lineEnded) return false;
    lineEnded = true;
    readline.output?.write('\n');
    return true;
  };
  const whenClosed = new Promise((_, reject) => readline.once('close', () => {
    closed = true;
    endOpenQuestion();
    reject(new InputClosed());
  }));
  whenClosed.catch(() => {});
  const answers = {
    async question(text) {
      if (waiting.length > 0 || closed) {
        readline.output?.write(`${text}\n`);
        if (waiting.length > 0) return waiting.shift();
        throw new InputClosed();
      }
      open += 1;
      lineEnded = false;
      try {
        const answer = await Promise.race([readline.question(text), whenClosed]);
        if (!readline.terminal) readline.output?.write('\n');
        return answer;
      } finally {
        open -= 1;
      }
    },
    async secretQuestion(text) {
      const out = readline.output;
      if (!readline.terminal || !out || waiting.length > 0 || closed) return answers.question(text);
      out.write(text);
      // While the answer is typed the terminal shows nothing: everything readline would echo is dropped.
      const write = out.write;
      restoreOutput = () => { out.write = write; restoreOutput = null; };
      out.write = (chunk, encoding, callback) => {
        const done = typeof encoding === 'function' ? encoding : callback;
        if (typeof done === 'function') process.nextTick(done);
        return true;
      };
      try {
        const answer = await answers.question('');
        if (Array.isArray(readline.history) && readline.history[0] === answer) readline.history.shift();
        return answer;
      } finally {
        restoreOutput?.();
        if (!lineEnded) out.write('\n'); // the line break the dropped echo would have ended the answer with
      }
    },
    endOpenQuestion
  };
  return answers;
}

// Why setup can no longer use an App whose stop means the next run creates it again.
function unusableClause({ reason, kind, appName }, repository) {
  if (reason === 'recorded') return `the ${kind} App "${appName}" for ${repository} is still on your GitHub account but this server no longer has what setup needs to use it`;
  if (reason === 'gone') return `the ${kind} App for ${repository} is no longer on your GitHub account`;
  if (reason === 'key-rejected') return `GitHub no longer accepts the saved key of the ${kind} App for ${repository}`;
  if (appName) return `the saved details of the ${kind} App "${appName}" on this server are ${reason}`;
  return `the saved details of the ${kind} App on this server are ${reason}`;
}

function severalClause([first, second], repository) {
  if (first.reason !== second.reason) return `${unusableClause(first, repository)} and ${unusableClause(second, repository)}`;
  if (first.reason === 'recorded') {
    return `the builder App "${first.appName}" and the release App "${second.appName}" for ${repository} are still on your GitHub account but this server no longer has what setup needs to use them`;
  }
  if (first.reason === 'gone') return `the builder and release Apps for ${repository} are no longer on your GitHub account`;
  if (first.reason === 'key-rejected') return `GitHub no longer accepts the saved keys of the builder and release Apps for ${repository}`;
  if (first.appName && second.appName) return `the saved details of the builder App "${first.appName}" and the release App "${second.appName}" on this server are ${first.reason}`;
  return `the saved details of the builder and release Apps on this server are ${first.reason}`;
}

function replacementProblem({ kind, reason, replacement: { attempted, retained } }) {
  const app = app => `"${app.name}" (${app.slug})`;
  const problem = reason === 'key-rejected'
    ? `GitHub no longer accepts the saved key of the ${kind} App ${app(attempted)}`
    : `the ${kind} App ${app(attempted)} is no longer on your GitHub account`;
  const check = reason === 'key-rejected'
    ? `Restore working credentials on this server for ${app(attempted)}`
    : `Check which ${kind} Apps are still on your GitHub account`;
  return `Setup stopped because ${problem}. Setup kept ${app(retained)} on its saved App list. ${check}, then try setup again.`;
}

const includesReplacement = stop => stop.replacement || stop.stops.some(item => item.replacement);

const UNREADABLE_APP_STOPS = {
  'list-unreadable': 'unreadable-app-list', 'details-unreadable': 'unreadable-app-details', 'pending-unreadable': 'unreadable-app-connection'
};

// The stop for an App file setup cannot read. When this run found Apps it can no longer use (unusable) and removed
// their records, the file is the one thing left in the way of creating them again: the stop says why they are
// unusable and has the owner delete them on GitHub before starting the file afresh.
function unreadableAppMessage({ reason, kind, unusable }, repository, terminalAppRecovery) {
  const { file, part, then } = UNREADABLE_APP_FILES[reason](kind, repository);
  const afresh = terminalAppRecovery
    ? `run \`godspeed-forge setup ${repository} --start-afresh ${part}\`, and setup ${then}`
    : `ask me to ${startAfreshWords(part)}, and setup ${then}`;
  if (unusable && includesReplacement(unusable)) {
    return `${appStop(unusable, repository, terminalAppRecovery)[0]} Setup could not read ${file}. To retry, ${afresh}.`;
  }
  if (unusable) {
    const why = unusable.reason === 'several' ? severalClause(unusable.stops, repository) : unusableClause(unusable, repository);
    const roles = unusable.reason === 'several' ? 'builder or release' : unusable.kind;
    return `Setup stopped because ${why}, and ${file} cannot be read. Delete any ${roles} App for ${repository} that your GitHub App settings still list, then ${afresh}.`;
  }
  if (reason === 'list-unreadable') {
    return `Setup stopped because ${file} cannot be read. If your GitHub App settings list a builder or release App for ${repository} that setup is not using, delete it, then ${afresh}.`;
  }
  return `Setup stopped because ${file} cannot be read. ${afresh[0].toUpperCase()}${afresh.slice(1)}.`;
}

function appStop(stop, repository, terminalAppRecovery) {
  const { reason, kind, stops, appName, apps } = stop;
  if (reason === 'not-writable') return [CREDENTIAL_LOCATION_MESSAGE, 'credential-location'];
  if (reason === 'recorded') {
    return [`Setup stopped because the ${kind} App "${appName}" for ${repository} is still on your GitHub account, but this server no longer has what setup needs to use it; delete "${appName}" in your GitHub App settings, then try setup again, which creates a new ${kind} App. Setup kept "${appName}" and deleted nothing.`, 'app-unusable'];
  }
  if (reason === 'two-apps') {
    const [usable, other] = apps;
    const retry = terminalAppRecovery
      ? `Run \`godspeed-forge setup ${repository}\` again and enter ${usable.slug} when prompted`
      : `Try setup again and answer ${usable.slug} in chat`;
    return [`Setup stopped because your GitHub account holds two ${kind} Apps for ${repository}: "${usable.name}" (${usable.slug}), whose key this server holds, and "${other.name}" (${other.slug}). Setup kept both and deleted nothing. ${retry} to use it from now on; delete the other in your GitHub App settings whenever you like.`, 'two-apps'];
  }
  if (reason === 'app-outside') {
    return [`Setup stopped because a ${kind} App named "${appName}" is already on your GitHub account, and setup did not make it, so this server does not hold its key and cannot use it. Setup created nothing and deleted nothing; delete "${appName}" in your GitHub App settings, then try setup again, which creates the ${kind} App.`, 'app-outside'];
  }
  if (reason === 'record-unchecked') {
    return [`Setup stopped because GitHub could not be reached to check whether the ${kind} App "${appName}" for ${repository} is still on your GitHub account. Restore this server's access to GitHub before trying setup again.`, 'app-record-check'];
  }
  if (reason === 'record-refused') {
    return [`Setup stopped because GitHub refused setup's request to check whether the ${kind} App "${appName}" for ${repository} is still on your GitHub account. Setup kept any App choices it had already verified and saved. Check that this server's GitHub sign-in is the GitHub account that owns "${appName}", then try setup again.`, 'app-record-refused'];
  }
  if (reason in UNREADABLE_APP_STOPS) return [unreadableAppMessage(stop, repository, terminalAppRecovery), UNREADABLE_APP_STOPS[reason]];
  if (reason === 'record-not-writable') {
    return [`Setup stopped because it could not save the list of GitHub Apps it keeps in the project folder for ${repository} on this server. Let setup write to that project folder before trying setup again.`, 'app-record'];
  }
  if (reason === 'leftover') {
    return [`Setup stopped because it could not finish connecting the ${kind} App. If GitHub created a ${kind} App for ${repository}, delete it in your GitHub App settings, then try setup again.`, 'leftover-app'];
  }
  if (reason === 'missing') {
    return [`Setup stopped because ${unusableClause({ reason, kind, appName }, repository)}, so setup can no longer use that App; delete ${appName ? `"${appName}"` : `the ${kind} App for ${repository}`} in your GitHub App settings, then try setup again, which creates a new ${kind} App.`,
      'missing-app-details'];
  }
  if (stop.replacement) return [replacementProblem(stop), reason === 'gone' ? 'app-missing' : 'app-key-rejected'];
  if (reason === 'several' && includesReplacement(stop)) {
    return [stops.map(item => appStop(item, repository, terminalAppRecovery)[0]).join(' '), 'apps-unusable'];
  }
  if (reason === 'several') {
    return [`Setup stopped because ${severalClause(stops, repository)}, so setup can no longer use either App; delete ${stops.every(stop => stop.reason === 'missing' && stop.appName) ? `"${stops[0].appName}" and "${stops[1].appName}"` : `any builder or release App for ${repository} that your GitHub App settings still list`}, then try setup again, which creates both Apps again.${stops.every(stop => stop.reason === 'recorded') ? ' Setup kept both and deleted nothing.' : ''}`, 'apps-unusable'];
  }
  if (reason === 'gone') {
    return [`Setup stopped because the ${kind} App for ${repository} is no longer on your GitHub account. Try setup again, which creates it again; if your GitHub App settings still list a ${kind} App for ${repository}, delete it first.`, 'app-missing'];
  }
  if (reason === 'uninstalled') {
    return [`Setup stopped because the ${kind} App is no longer installed on ${repository}. Try setup again, which asks you to install it again.`, 'app-not-installed'];
  }
  if (reason === 'unchecked') {
    return [`Setup stopped because GitHub could not be reached to check the ${kind} App for ${repository}. Restore this server's access to GitHub before trying setup again.`, 'github-check'];
  }
  if (reason === 'refused') {
    return [`Setup stopped because GitHub refused setup's request to check the ${kind} App for ${repository}. Setup kept any App choices it had already verified and saved. Try setup again; if GitHub refuses again, check in your GitHub settings that the ${kind} App is still installed on ${repository}.`, 'github-refused'];
  }
  if (reason === 'key-rejected') {
    return [`Setup stopped because GitHub no longer accepts the saved key of the ${kind} App for ${repository}. If your GitHub App settings still list a ${kind} App for ${repository}, delete it, then try setup again, which creates it again.`, 'app-key-rejected'];
  }
  if (reason === 'clock') {
    return [`Setup stopped because GitHub did not accept the sign-in of the ${kind} App for ${repository}, as this server's clock is off. Correct this server's clock, then try setup again.`, 'app-clock'];
  }
  if (reason === 'pending') {
    return [`Setup stopped because GitHub could not be reached to finish connecting the ${kind} App. Try setup again; it will try to finish this App, and if GitHub no longer accepts it, setup will say what to do.`, 'github-pending'];
  }
  return [UNEXPECTED_MESSAGE, 'unexpected'];
}

async function stopFor(error, repository, shownPage, terminalAppRecovery) {
  if (error instanceof SetupInterrupted) return [await signalStopMessage(error.signal, shownPage, repository), 'interrupted'];
  if (error instanceof SetupStop) return [error.message, error.reason];
  if (error instanceof InputClosed) return [INPUT_CLOSED_MESSAGE, 'input-closed'];
  if (error instanceof AppSetupStop) return appStop(error, repository, terminalAppRecovery);
  return [UNEXPECTED_MESSAGE, 'unexpected'];
}

// The one way setup stops: one plain sentence, after the line saying which GitHub Apps are kept whenever this
// server holds the details of one (apps, from savedApps), then a ReportedSetupError naming the reason (the
// SetupInterrupted itself for a signal).
async function reportStop(error, { output, apps = {}, repository, shownPage, terminalAppRecovery }) {
  const [message, reason] = await stopFor(error, repository, shownPage, terminalAppRecovery);
  const kept = appsKeptMessage(apps);
  if (kept) output(kept);
  output(message);
  throw error instanceof SetupInterrupted ? error : new ReportedSetupError(reason);
}

// Runs step; a file system error it raises (one carrying a code such as EACCES) becomes the given stop.
async function onFileError(message, reason, step) {
  try {
    return await step();
  } catch (error) {
    if (typeof error?.code === 'string') throw new SetupStop(message, reason);
    throw error;
  }
}

function settingsStop(error) {
  if (error?.secretField) return new SetupStop(SETTINGS_SECRET_MESSAGE(error.secretField), 'settings-secret');
  if (typeof error?.code === 'string') return new SetupStop(SETTINGS_MESSAGE, 'settings');
  return error;
}

// apps: the Apps whose details this server holds, for the kept-Apps line, when known. Missing settings are
// written with the defaults; unreadable ones stop, unless the owner asked to start them afresh (startAfresh).
export async function loadSettings(path, output, apps, startAfresh) {
  try {
    let saved = await readConfig(path);
    if (saved.state === 'unreadable' && saved.kind !== 'denied' && startAfresh === 'settings') {
      await startFileAfresh(path);
      saved = { state: 'missing' };
    }
    if (saved.state === 'missing') {
      await installDefaults(path);
      saved = await readConfig(path);
    }
    if (saved.kind === 'denied') throw new SetupStop(SETTINGS_DENIED_MESSAGE, 'unreadable-denied');
    if (saved.state !== 'readable') throw new SetupStop(UNREADABLE_MESSAGES.settings, 'unreadable-settings');
    return saved.value;
  } catch (error) {
    await reportStop(settingsStop(error), { output, apps: await apps?.() });
  }
}

// The Apps whose details this server holds for repository, or none when its name is not valid.
function appsHeld(repository, paths) {
  if (!isRepositoryName(repository)) return {};
  return savedApps({
    stateDirectory: projectStatePath(paths.state, repository),
    credentialDirectory: credentialPath(paths.state, repository)
  });
}

// Exit code of `godspeed-forge setup`: 0 when setup completed or was already done, 1 when it stopped, and the
// signal's code (130 or 143) when a signal stopped it. options are setupRepository's; without options.config
// the settings are read from paths.config. options.startAfresh names the one file (START_AFRESH_PARTS) the owner
// asked setup to replace when it cannot read it.
export async function setupCommand(repository, options) {
  try {
    const config = options.config
      ?? await loadSettings(options.paths.config, options.output, () => appsHeld(repository, options.paths), options.startAfresh);
    const result = await setupRepository(repository, { ...options, config });
    // Finished: where this server can run the factory driver, the command installs it. What stops it is said, never fails setup.
    // result: { completed, checkout, agent }, agent being the coding assistant setup used (claude or codex), when known.
    if (options.afterSetup) { try { await options.afterSetup(repository, config, result); } catch { /* said by the hook itself */ } }
    return 0;
  } catch (error) {
    if (!(error instanceof ReportedSetupError)) options.output(UNEXPECTED_MESSAGE);
    return error instanceof SetupInterrupted ? error.exitCode : 1;
  }
}

// apps: the Apps whose details this server holds (savedApps), read only when the folder cannot be written.
async function prepareStateDirectory(path, apps) {
  try {
    await files.mkdir(path, { recursive: true, mode: 0o700 });
    await files.access(path, constants.W_OK);
  } catch (error) {
    if (typeof error?.code !== 'string') throw error;
    const { builder, release } = await apps();
    throw new SetupStop(builder || release ? PROGRESS_MESSAGES.appsKept : PROGRESS_MESSAGES.nothingMade, 'progress');
  }
}

// Each pattern matches the start of a refusal the pinned factory's doctor raises (factory/consumer.py at
// FACTORY_REVISION), after its "Factory refused: " prefix. A folder a command runs in that is missing, or is a
// file, is reported as PosixPath('…'); the doctor runs commands only in the project, which setup has just used,
// and in the downloaded build tools. A failing command is reported as "Command exited N: [its first three
// words]"; the git commands named here are the ones the doctor runs in the downloaded build tools. The report
// itself is never shown to the owner; a refusal no pattern knows gets the general message. A refusal marked
// REPLACE_DOWNLOAD means the downloaded build tools are missing, damaged or failing: the next setup run
// deletes that download before the build tools are installed, so they are downloaded again.
const REPLACE_DOWNLOAD = true;
const FINAL_CHECK_REFUSALS = [
  [/^Holdout fence is open: (?:a builder reading the scenarios|the verifier reading the scenarios|a builder reading a source file) exited (-?\d+), expected \d+\./,
    match => (match[1] === '127' || match[1] === '1') ? FINAL_CHECK_MESSAGES.pythonCommand : FINAL_CHECK_MESSAGES.guardOpen],
  [/^(?:Holdout fence not registered in |\.ignore does not list )/, () => FINAL_CHECK_MESSAGES.guardMissing],
  [/^No bash to run the holdout fence/, () => FINAL_CHECK_MESSAGES.noBash],
  [/^(?:Integration pin required|Invalid consumer settings|Integration revision must be|Source must use an immutable per-pin directory|'[A-Za-z_]+'\s*$)/,
    () => FINAL_CHECK_MESSAGES.settings],
  [/^(?:Source SHA mismatch|Pinned source has changes|Source authoring directory escapes|Source authoring symlink|Untracked authoring file in pinned source|Incomplete Archon source|Archon dependencies missing)/,
    () => FINAL_CHECK_MESSAGES.sourceDamaged, REPLACE_DOWNLOAD],
  [/^(?:Pinned CLI missing workflow|Incomplete integration source|Native workflow discovery errors|Native workflow list returned no|Invalid native response|Workflow\/command validation failed)/,
    () => FINAL_CHECK_MESSAGES.pinIncomplete],
  [/^\[Errno 2\] No such file or directory: '(?:[^']*\/)?([A-Za-z0-9][A-Za-z0-9._-]{0,39})'/,
    match => FINAL_CHECK_MESSAGES.programMissing(match[1])],
  [/^\[Errno (?:2\] No such file or directory|20\] Not a directory): PosixPath\('/,
    () => FINAL_CHECK_MESSAGES.sourceMissing, REPLACE_DOWNLOAD],
  [/^Command exited -?\d+: \['git', '(?:rev-parse', 'HEAD|status', '--porcelain|ls-files)'/,
    () => FINAL_CHECK_MESSAGES.sourceDamaged, REPLACE_DOWNLOAD],
  [/^Command exited -?\d+: \['(?:[^']*[\/\\])?bun(?:\.exe)?'/,
    () => FINAL_CHECK_MESSAGES.toolsFail, REPLACE_DOWNLOAD],
  [/^Command '.*' timed out after /, () => FINAL_CHECK_MESSAGES.timeout]
];

// The folder holding the downloaded build tools, as the project's factory settings record it, or null when
// the record does not name one setup may delete. The pinned factory only accepts a download folder named with
// the full revision it holds, so anything else is not a download and is left alone.
async function buildToolsFolder(checkout) {
  try {
    const { source } = JSON.parse(await files.readFile(join(checkout, FACTORY_SETTINGS), 'utf8'));
    if (isDownloadFolder(source)) return source;
  } catch {}
  return null;
}

function isDownloadFolder(folder) {
  return typeof folder === 'string' && isAbsolute(folder) && normalize(folder) === folder
    && /^[0-9a-f]{40}$/.test(basename(folder));
}

// { message, replaceDownload } for the doctor's report.
function finalCheckResult(report) {
  const refusal = report.match(/^Factory refused: (.*)$/m)?.[1];
  if (refusal === undefined) {
    return { message: /has no attribute '(?:is_relative_to|removeprefix)'|^SyntaxError: /m.test(report)
      ? FINAL_CHECK_MESSAGES.pythonTooOld : FINAL_CHECK_MESSAGE };
  }
  for (const [pattern, message, replaceDownload = false] of FINAL_CHECK_REFUSALS) {
    const match = refusal.match(pattern);
    if (match) return { message: message(match), replaceDownload };
  }
  return { message: FINAL_CHECK_MESSAGE };
}

// Remembers, in the project's state folder, which download the next setup run replaces. Failing to save it
// leaves that download as it is, and the next final check finds it again.
async function markDownloadForReplacement(stateDirectory, checkout) {
  const folder = await buildToolsFolder(checkout);
  if (folder) await writePrivateJson(join(stateDirectory, REPLACE_DOWNLOAD_FILE), { folder }).catch(() => {});
}

// Deletes the download an earlier final check found missing, damaged or failing, so that installing the build
// tools downloads them again. A download that cannot be deleted is left for the final check to find again.
// marker is the record naming that download, as readSavedFile found it. When it cannot be read, the download
// the project's factory settings name is deleted instead and the record stays.
async function replaceMarkedDownload(stateDirectory, marker, checkout) {
  if (marker.state === 'missing') return;
  try {
    const folder = marker.state === 'readable' ? marker.value.folder : await buildToolsFolder(checkout);
    if (isDownloadFolder(folder)) await files.rm(folder, { recursive: true, force: true });
    if (marker.state === 'readable') await files.rm(join(stateDirectory, REPLACE_DOWNLOAD_FILE), { force: true });
  } catch {}
}

export function isRepositoryName(repository) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) && !repository.includes('..');
}

async function pathExists(path) {
  try { await files.access(path); return true; } catch { return false; }
}

export function repositoryFromRemote(remote) {
  const value = remote.trim().replace(/\.git$/, '');
  const match = value.match(/^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+)$/i);
  return match?.[1].toLowerCase() ?? null;
}

// null when git ran but found no GitHub origin; process.run rejects without stderr only when git could not start.
async function originRepository(git, target, commands) {
  try {
    return repositoryFromRemote((await commands.run(git, ['remote', 'get-url', 'origin'], { cwd: target })).stdout);
  } catch (error) {
    if (!('stderr' in error)) throw error;
    return null;
  }
}

export async function prepareCheckout(repository, projectsRoot, commands) {
  const git = commands.names?.git ?? 'git';
  const gh = commands.names?.gh ?? 'gh';
  const target = resolve(projectsRoot, repository);
  if (await pathExists(target)) {
    const copy = await files.stat(join(target, '.git')).then(entry => entry.isDirectory(), () => false);
    if (!copy) throw new SetupStop(CHECKOUT_MESSAGES.notCopy(repository), 'checkout');
    const origin = await originRepository(git, target, commands);
    if (origin === null) throw new SetupStop(CHECKOUT_MESSAGES.unknownOrigin(repository), 'checkout');
    if (origin !== repository.toLowerCase()) throw new SetupStop(CHECKOUT_MESSAGES.otherRepository(repository), 'checkout');
    return target;
  }
  await files.mkdir(resolve(projectsRoot, repository.split('/')[0]), { recursive: true });
  try {
    await commands.run(gh, ['repo', 'clone', repository, target]);
  } catch (error) {
    const refused = REPOSITORY_REFUSED.test(`${error?.stderr ?? ''}\n${error?.stdout ?? ''}`);
    throw new SetupStop(CHECKOUT_MESSAGES[refused ? 'refused' : 'download'](repository), 'checkout');
  }
  return target;
}

async function downloadFactory(cache, commands) {
  const git = commands.names?.git ?? 'git';
  if (!(await pathExists(join(cache, '.git')))) {
    await files.mkdir(cache, { recursive: true, mode: 0o700 });
    await commands.run(git, ['clone', '--no-checkout', FACTORY_REPOSITORY, cache]);
  }
  await commands.run(git, ['fetch', '--depth', '1', 'origin', FACTORY_REVISION], { cwd: cache });
  await commands.run(git, ['checkout', '--detach', FACTORY_REVISION], { cwd: cache });
  const head = (await commands.run(git, ['rev-parse', 'HEAD'], { cwd: cache })).stdout.trim();
  if (head !== FACTORY_REVISION) throw Object.assign(new Error('The factory revision could not be verified.'), { revision: true });
}

// The cache is setup's own download folder. A copy an earlier run left behind (an interrupted download, or one
// changed since) can make every later download in it fail, so when it does, setup starts again from nothing.
async function prepareFactory(cache, commands) {
  const existing = await pathExists(join(cache, '.git'));
  try {
    await downloadFactory(cache, commands);
    return;
  } catch (error) {
    if (!existing) throw error;
  }
  await files.rm(cache, { recursive: true, force: true });
  await downloadFactory(cache, commands);
}

function downloadMessage(error) {
  return error?.revision || REVISION_MISSING.test(`${error?.stderr ?? ''}\n${error?.stdout ?? ''}`)
    ? DOWNLOAD_MESSAGES.revision : DOWNLOAD_MESSAGES.unreachable;
}

// mission.json sits in the project state folder, so failing to save it is a settings stop. A failed save also
// tells the owner the answers were not kept, because the next run asks them again; when one answer was already
// saved, it names only the other one, the only question the next run asks.
// The first answer is saved as soon as it is given, so a setup stopped at the second question asks only that
// one next time. An empty first answer is not saved.
// saved is what readSavedState found. When the answers file cannot be read, setup takes what it can from the
// mission section it generated in the project, asks only what it could not find there, and saves nothing over
// that file: the answers it ends with go into the project's mission, where the next run finds them again.
// draft, when given, is async () => { purpose?, users? } (the chat's setup): what it finds is shown and saved only after
// the owner says yes; otherwise the owner is asked as usual.
async function missionAnswers(path, saved, prompt, { draft, output } = {}) {
  const entry = saved.missionAnswers;
  // kept: the answer already in the file, if any; the stop then names only the answer that was not kept.
  const save = (answers, kept) => entry.state === 'unreadable' ? undefined : onFileError(
    kept ? MISSION_ANSWER_NOT_SAVED_MESSAGES[kept === 'purpose' ? 'users' : 'purpose'] : MISSION_ANSWERS_NOT_SAVED_MESSAGE,
    'settings', () => writePrivateJson(path, answers));
  let stored = entry.state === 'readable' ? entry.value
    : entry.state === 'unreadable' && saved.missionFile.state === 'readable' ? generatedMissionAnswers(saved.missionFile.value) : {};
  if (stored.purpose && stored.users) return stored;
  const drafted = draft && !stored.purpose && !stored.users ? await draft() : null;
  if (drafted?.purpose || drafted?.users) {
    output(DRAFT_MESSAGES.shown(drafted));
    if (String(await prompt(DRAFT_MESSAGES.question)).trim().toLowerCase() === 'yes') {
      stored = { ...(drafted.purpose && { purpose: drafted.purpose }), ...(drafted.users && { users: drafted.users }) };
      await save(stored);
      if (stored.purpose && stored.users) return stored;
    }
  }
  let purpose = stored.purpose;
  let kept = stored.purpose ? 'purpose' : stored.users ? 'users' : null;
  if (!purpose) {
    purpose = (await prompt('What is this software for?')).trim();
    if (purpose && !stored.users) { await save({ purpose }); kept = 'purpose'; }
  }
  const users = stored.users || (await prompt('Who uses it?')).trim();
  if (!purpose || !users) throw new SetupStop(MISSION_ANSWERS_MESSAGE, 'mission');
  await save({ purpose, users }, kept);
  return { purpose, users };
}

// The answers in the mission section setup generated in the project (see recordMission), each only when present.
function generatedMissionAnswers(text) {
  const section = text.match(/\n## Project mission\n([\s\S]*)$/)?.[1] ?? '';
  const answer = label => section.match(new RegExp(`^${label}: (.*)$`, 'm'))?.[1].trim();
  const answers = {};
  const purpose = answer('What this software is for');
  const users = answer('Who uses it');
  if (purpose) answers.purpose = purpose;
  if (users) answers.users = users;
  return answers;
}

// A mission file that is missing becomes the read stop, one setup cannot read the unreadable-file stop, and a
// file system error while writing it the save stop.
async function recordMission(path, purpose, users, repository) {
  const saved = await readSavedFile(path, { json: false });
  if (saved.state === 'missing') throw new SetupStop(MISSION_FILE_MESSAGES.read(repository), 'mission-file');
  if (saved.state === 'unreadable') throw new SetupStop(UNREADABLE_MESSAGES.mission(repository), 'unreadable-mission-file');
  const existing = saved.value;
  const block = `\n${MISSION_HEADING}\n\nWhat this software is for: ${purpose}\n\nWho uses it: ${users}\n`;
  const updated = existing.includes(MISSION_HEADING)
    ? existing.replace(/\n## Project mission\n[\s\S]*$/, block)
    : `${existing.trimEnd()}${block}`;
  await onFileError(MISSION_FILE_MESSAGES.write(repository), 'mission-file', () => files.writeFile(path, updated));
}

// What a failure while setting up the GitHub Apps stops with. The GitHub page is only named when one is on screen.
function appsStop(error, progress) {
  if (error instanceof AppSetupStop || error instanceof InputClosed) return error;
  const stepMessage = error instanceof AppStepError && error.kind ? APP_STEP_MESSAGES[error.step]?.(error.kind) : undefined;
  if (stepMessage) return new SetupStop(stepMessage, 'github');
  if (typeof error?.code === 'string') return new SetupStop(SETTINGS_MESSAGE, 'settings');
  return new SetupStop(progress.pageWasShown ? GITHUB_CONNECTION_MESSAGE : GITHUB_UNREACHED_MESSAGE, 'github');
}

// The project still holds the mission setup wrote (missionFile, as readSavedState found it) and passes the final
// check. Anything failing is left for the setup pass that follows to repair, or to report as a first run would.
async function finishedProjectWorks(missionFile, checkout, commands, python) {
  if (!(missionFile.state === 'readable' && missionFile.value.includes(MISSION_HEADING))) return false;
  return commands.run(python, ['factory/consumer.py', 'doctor'], { cwd: checkout }).then(() => true, () => false);
}

// options.interrupted, when given, resolves with the name of a signal (SIGINT or SIGTERM) that ends setup.
// Setup then stops where it is, says so through the one stop path, and rejects with SetupInterrupted. The step
// it was on says nothing more; the caller stops whatever that step had running.
export async function setupRepository(repository, options) {
  // unopenedPage, shownPage and pageWasShown: see createApp.
  const progress = { unopenedPage: null, shownPage: null, pageWasShown: false };
  let stopped = false;
  const output = value => { if (!stopped) options.output(value); };
  const interrupted = options.interrupted
    ? options.interrupted.then(signal => { throw new SetupInterrupted(signal); })
    : new Promise(() => {});
  interrupted.catch(() => {});
  try {
    if (!isRepositoryName(repository)) throw new SetupStop(REPOSITORY_NAME_MESSAGE, 'repository-name');
    const release = await holdSetup(options.paths.state, repository);
    if (!release) throw new SetupStop(SETUP_RUNNING_MESSAGE(repository), 'in-progress');
    try {
      return await Promise.race([runSetup(repository, { ...options, output }, progress), interrupted]);
    } catch (error) {
      stopped = true;
      if (error instanceof SetupInterrupted) {
        // The stopped run unlinks the temporaries of its saves still in flight, not awaited so that a hung
        // file system never delays the stop sentence; the exit wait for pending requests lets it finish.
        abandonSaves();
      }
      // Stopped before an App page was shown: GitHub made no App, so the next run starts that App afresh.
      if (error instanceof SetupInterrupted && progress.unopenedPage) await discardPending(progress.unopenedPage);
      throw error;
    } finally {
      stopped = true;
      await release();
    }
  } catch (error) {
    stopped = true;
    // Every stop says which Apps are kept, whether this run made them or an earlier one did, installed or not.
    const apps = await appsHeld(repository, options.paths);
    await reportStop(error, { output: options.output, apps, repository, shownPage: progress.shownPage, terminalAppRecovery: options.terminalAppRecovery });
  }
}

// The project folder is still a copy of the repository and still holds the settings the build tools wrote:
// true or false, or a stop when the folder cannot be looked in.
async function buildToolsPresent(checkout, repository) {
  if (typeof checkout !== 'string') return false;
  const look = async check => {
    try {
      return await check();
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
      if (typeof error?.code === 'string') throw new SetupStop(PROJECT_FOLDER_UNREADABLE_MESSAGE(repository), 'project-folder');
      throw error;
    }
  };
  if (!(await look(async () => (await files.stat(join(checkout, '.git'))).isDirectory()))) return false;
  return look(async () => { await files.access(join(checkout, FACTORY_SETTINGS), constants.R_OK); return true; });
}

// What the factory's installer left in the checkout, when the owner installed it: its settings file, its program, the
// mission, and no sign that this Forge ever began installing here. -> { revision } (a 40-character hex string, or null
// when the settings do not say) or null.
async function installedFactory(checkout, stateDirectory, repository) {
  const present = async path => {
    try {
      await files.access(path);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
      throw new SetupStop(PROJECT_FOLDER_UNREADABLE_MESSAGE(repository), 'project-folder');
    }
  };
  const marks = [join(checkout, FORGE_INSTALL_FILE), join(checkout, APP_RECORD), join(stateDirectory, 'mission.json'), join(stateDirectory, 'factory-setup.json')];
  for (const mark of marks) if (await present(mark)) return null;
  if (!(await present(join(checkout, FACTORY_SETTINGS))) || !(await present(join(checkout, 'factory/consumer.py'))) || !(await present(join(checkout, 'MISSION.md')))) return null;
  let settings;
  try {
    settings = JSON.parse(await files.readFile(join(checkout, FACTORY_SETTINGS), 'utf8'));
  } catch (error) {
    if (typeof error?.code === 'string') throw new SetupStop(PROJECT_FOLDER_UNREADABLE_MESSAGE(repository), 'project-folder');
    return null;
  }
  if (!settings || typeof settings !== 'object') return null;
  const hex = value => (typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : null);
  return { revision: hex(settings.revision) ?? (typeof settings.source === 'string' ? hex(basename(settings.source)) : null) };
}

// A project that already runs the factory joins the Forge as it is: nothing in the project or the factory changes, and
// the Apps the owner named in the Forge's config are used in place of new ones (a project that names none gets the
// Forge's two Apps made, which touches no file of the factory). Says what it adopted and, when the installed build tools
// are not the ones this Forge pins, that it left them.
async function adoptFactory({ repository, factory, config, stateDirectory, credentialDirectory, registrationPath, checkout, agent, github, commands, output, progress, prompt, saved }) {
  const named = config.adoptedApps?.[repository];
  let apps;
  try {
    apps = named
      ? await adoptApps({ repository, named, stateDirectory, credentialDirectory, github })
      : await createApps({ repository, stateDirectory, credentialDirectory, checkout, gh: commands.names?.gh ?? 'gh', github, output, progress, prompt, saved: saved.apps });
  } catch (error) {
    if (error instanceof AdoptedAppProblem) throw new SetupStop(error.message, 'github');
    throw appsStop(error, progress);
  }
  output(ADOPTION_MESSAGES.found(repository));
  output(ADOPTION_MESSAGES.kept);
  if (named) output(ADOPTION_MESSAGES.apps(apps));
  if (!factory.revision) output(ADOPTION_MESSAGES.revisionUnknown);
  else if (factory.revision !== ARCHON_REVISION) output(ADOPTION_MESSAGES.revisionDiffers(factory.revision, ARCHON_REVISION));
  // A finished record setup cannot read stays as it is (see runSetup).
  if (saved.registration.state !== 'unreadable') {
    await onFileError(REGISTRATION_MESSAGE, 'registration',
      () => writePrivateJson(registrationPath, { repository, checkout, completed: true, agent, adopted: true }));
  }
  output(ADOPTION_MESSAGES.done(repository, readySentence(repository)));
  return { completed: true, checkout, agent, adopted: true };
}

async function isOlderArchon(checkout, repository) {
  let settings;
  try {
    settings = await files.readFile(join(checkout, FACTORY_SETTINGS), 'utf8');
  } catch (error) {
    if (typeof error?.code === 'string') throw new SetupStop(PROJECT_FOLDER_UNREADABLE_MESSAGE(repository), 'project-folder');
    throw error;
  }
  try {
    const { source } = JSON.parse(settings);
    return isDownloadFolder(source) && basename(source) !== ARCHON_REVISION;
  } catch {
    return false;
  }
}

// Installs the pinned Archon source's dependencies before init, so the install is a call of its own. The folder is
// the one init is told to use through --cache and --bun (initArguments); an existing folder is
// left to init, which verifies it and installs when node_modules is missing. A failed step removes the new folder,
// so a rerun starts clean and init never meets a half-installed tree.
const archonCache = () => join(homedir(), ARCHON_CACHE);

function initArguments(commands) {
  const bun = commands.names?.bun;
  return ['init', '--source', ARCHON_SOURCE, '--revision', ARCHON_REVISION, '--cache', archonCache(), ...(bun ? ['--bun', bun] : [])];
}

async function installArchonDependencies(commands) {
  const git = commands.names?.git ?? 'git';
  const destination = join(archonCache(), ARCHON_REVISION);
  if (await pathExists(destination)) return;
  try {
    await files.mkdir(join(destination, '..'), { recursive: true });
    await commands.run(git, ['clone', '--no-hardlinks', '--no-checkout', ARCHON_SOURCE, destination]);
    await commands.run(git, ['checkout', '--detach', ARCHON_REVISION], { cwd: destination });
    await commands.run(commands.names?.bun ?? 'bun', ['install', '--frozen-lockfile'], { cwd: destination });
  } catch {
    await files.rm(destination, { recursive: true, force: true });
    throw new SetupStop(INITIALIZATION_MESSAGE, 'initialization');
  }
}

const BROWSER_MESSAGES = {
  passed: 'The browser check passed: the browser opened a local page and read its text.',
  failed: 'Setup stopped because the browser tool could not be installed or could not open a page. Run the Forge\'s install line on this server again, then try setup again.'
};

// Installs the browser tool for this user when its command is not found, fetches its browser, and proves it opens a
// page. The PATH starts with the directories the factory's driver gives this user, so a tool found here is found there.
async function ensureBrowser(commands, config, output) {
  const browser = { ...DEFAULT_BROWSER, ...config.browser };
  const env = { ...process.env, PATH: `${homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin${process.env.PATH ? `:${process.env.PATH}` : ''}` };
  const bash = script => commands.run('bash', ['-c', script], { env });
  try {
    await bash(`command -v agent-browser || npm install -g --prefix "$HOME/.local" --no-fund --no-audit ${browser.package}@${browser.version}`);
    await bash('agent-browser install');
    await bash(BROWSER_PROOF);
  } catch {
    throw new SetupStop(BROWSER_MESSAGES.failed, 'browser');
  }
  output(BROWSER_MESSAGES.passed);
}

// Every file setup has saved for repository, and the project's mission file, each as readSavedFile finds it, read
// once at the start of a run, before any GitHub page or question.
async function readSavedState({ stateDirectory, credentialDirectory, checkout }) {
  return {
    registration: await readSavedFile(join(stateDirectory, 'registration.json')),
    missionAnswers: await readSavedFile(join(stateDirectory, 'mission.json')),
    downloadMarker: await readSavedFile(join(stateDirectory, REPLACE_DOWNLOAD_FILE)),
    missionFile: await readSavedFile(join(checkout, 'MISSION.md'), { json: false }),
    apps: await readAppState({ stateDirectory, credentialDirectory, checkout })
  };
}

// Replaces the file the owner asked setup to start afresh (part), only when setup cannot read it, and puts in
// saved what setup then holds for it.
async function startAfresh(part, saved, { repository, checkout, stateDirectory, credentialDirectory }) {
  const replace = async (entry, path, write, stop) => {
    if (entry.state !== 'unreadable' || entry.kind === 'denied') return entry;
    try {
      await startFileAfresh(path);
      return await write?.() ?? { state: 'missing' };
    } catch (error) {
      if (typeof error?.code === 'string') throw stop;
      throw error;
    }
  };
  if (part === 'mission') {
    const path = join(checkout, 'MISSION.md');
    saved.missionFile = await replace(saved.missionFile, path, async () => {
      await files.writeFile(path, '# Mission\n');
      return { state: 'readable', value: '# Mission\n' };
    }, new SetupStop(MISSION_FILE_MESSAGES.write(repository), 'mission-file'));
  }
  for (const [name, key] of SAVED_FILES) {
    if (part !== name) continue;
    const file = { missionAnswers: 'mission.json', registration: 'registration.json', downloadMarker: REPLACE_DOWNLOAD_FILE }[key];
    saved[key] = await replace(saved[key], join(stateDirectory, file), undefined, new SetupStop(SETTINGS_MESSAGE, 'settings'));
  }
  if (part === 'app-list') {
    saved.apps.list = await replace(saved.apps.list, join(checkout, APP_RECORD), undefined, new AppSetupStop('record-not-writable'));
  }
  for (const [kind, file] of AFRESH_PARTS[part]?.appFiles ?? []) {
    const entry = saved.apps[kind];
    const notWritable = new AppSetupStop('not-writable', kind);
    if (file === 'details') {
      entry.details = await replace(entry.details, join(credentialDirectory, `${kind}-app.json`), undefined, notWritable);
      entry.legacy = await replace(entry.legacy, join(stateDirectory, `${kind}-app.json`), undefined, notWritable);
    } else {
      const path = join(credentialDirectory, `${kind}-app-pending.json`);
      entry.pending = await replace(entry.pending, path, async () => {
        await writePrivateJson(path, { code: null });
        return { state: 'readable', value: { code: null } };
      }, notWritable);
    }
  }
}

const anyUnreadable = saved => anyAppFileUnreadable(saved.apps)
  || [saved.registration, saved.missionAnswers, saved.downloadMarker, saved.missionFile].some(entry => entry.state === 'unreadable');

async function runSetup(repository, options, progress) {
  const { config, paths, github, prompt, output } = options;
  const commands = { ...options.commands, names: config.commands };
  const stateDirectory = projectStatePath(paths.state, repository);
  const credentialDirectory = credentialPath(paths.state, repository);
  const registrationPath = join(stateDirectory, 'registration.json');
  const missionPath = join(stateDirectory, 'mission.json');
  const projectFolder = resolve(config.projectsRoot, repository);
  // Before reading or writing anything, remove temporaries an earlier stopped run left beside its saves (#100).
  for (const folder of [stateDirectory, credentialDirectory, join(projectFolder, '.git')]) {
    await removeStaleTemporaries(folder);
  }
  const saved = await readSavedState({ stateDirectory, credentialDirectory, checkout: projectFolder });
  await startAfresh(options.startAfresh, saved, { repository, checkout: projectFolder, stateDirectory, credentialDirectory });
  // A saved file setup cannot read and cannot recover stops setup here, before it shows a page or asks anything.
  const entries = [saved.registration, saved.missionAnswers, saved.downloadMarker, saved.missionFile];
  if (entries.some(entry => entry.state === 'unreadable' && entry.kind === 'denied') || anyAppFileDenied(saved.apps)) {
    throw new SetupStop(DENIED_MESSAGE(repository), 'unreadable-denied');
  }
  if (saved.missionFile.state === 'unreadable') throw new SetupStop(UNREADABLE_MESSAGES.mission(repository), 'unreadable-mission-file');
  for (const [part, key, file] of SAVED_FILES) {
    if (saved[key].state === 'unreadable') throw savedFileStop(part, file, repository);
  }
  const unreadableApps = unreadableAppStop(saved.apps);
  if (unreadableApps) throw unreadableApps;
  const registration = saved.registration.value;
  const python = commands.names?.python ?? 'python3';
  // Once per run: an App whose details were gone already removed the record before its own records went.
  let forgotten = false;
  const forgetFinished = async () => {
    if (forgotten) return;
    await onFileError(SETTINGS_MESSAGE, 'settings', () => files.rm(registrationPath, { force: true }));
    forgotten = true;
  };
  // A finished setup is reported as such only while what it made is still there and works. When an App or the
  // build tools are gone the record of the finished setup goes too and setup stops, so the next run sets up what
  // is missing; when GitHub could not be asked, refused to be asked, or refused an App's sign-in because of this
  // server's clock, nothing changes and the next run asks again. An App whose details are gone goes after the
  // record. When the mission is gone or the final check fails, the record goes and this run sets the project up
  // again, reusing the Apps and the saved mission answers. It does the same, without checking, when setup cannot
  // read a file it saved, or the owner asked it to start one afresh.
  if (registration?.completed === true && registration.repository === repository) {
    if (!anyUnreadable(saved) && !options.startAfresh) {
      try {
        await checkApps({ repository, stateDirectory, credentialDirectory, checkout: registration.checkout, gh: commands.names?.gh ?? 'gh', github, prompt, beforeRemoving: forgetFinished, saved: saved.apps });
      } catch (error) {
        // An App that is gone, uninstalled, without usable details or whose saved key GitHub no longer accepts: the
        // next run sets it up again. (Missing details forgot the record before they went.) Any other stop changed
        // nothing, and the next run checks again.
        if (error instanceof AppSetupStop && ['missing', 'several', 'gone', 'key-rejected', 'uninstalled'].includes(error.reason)) {
          await forgetFinished();
        }
        throw error;
      }
      if (!(await buildToolsPresent(registration.checkout, repository))) {
        await forgetFinished();
        throw new SetupStop(BUILD_TOOLS_MISSING_MESSAGE(repository), 'factory-missing');
      }
      if (registration.adopted === true) {
        output(`The Forge is already set up for ${repository}.`);
        return { completed: true, alreadySetUp: true, checkout: registration.checkout, agent: registration.agent };
      }
      // A project an older Forge set up names that Forge's Archon revision in its download folder: run setup through
      // again so init moves it to ours. The older revision's folder stays, because runs already in flight use it.
      if (!(await isOlderArchon(registration.checkout, repository))
        && await finishedProjectWorks(saved.missionFile, registration.checkout, commands, python)) {
        output(`The Forge is already set up for ${repository}.`);
        return { completed: true, alreadySetUp: true, checkout: registration.checkout, agent: registration.agent };
      }
    }
    await forgetFinished();
  }
  // Before anything is downloaded: the sign-ins. The command passes options.signIn (lib/signin.mjs), which signs this
  // server in to GitHub and to Claude Code or Codex when either is missing; without it setup only looks for a
  // signed-in coding assistant.
  const agent = options.signIn
    ? await options.signIn({ repository, run: commands.run, prompt, promptSecret: options.promptSecret ?? prompt, output, gh: commands.names?.gh ?? 'gh' })
    : await findSignedInAgent(commands.run);
  if (!agent) throw new SetupStop(NO_SIGNED_IN_AGENT_MESSAGE, 'agent');
  const agentName = agent === 'claude' ? 'Claude Code' : 'Codex';
  output(`Using ${agentName} to set up the Forge.`);

  await prepareStateDirectory(stateDirectory, () => savedApps({ stateDirectory, credentialDirectory }));
  const checkout = await prepareCheckout(repository, config.projectsRoot, commands);
  const factory = await installedFactory(checkout, stateDirectory, repository);
  if (factory) {
    await ensureBrowser(commands, config, output);
    return adoptFactory({ repository, factory, config, stateDirectory, credentialDirectory, registrationPath, checkout, agent, github, commands, output, progress, prompt, saved });
  }
  const factoryCache = join(paths.state, 'factory');
  try {
    await prepareFactory(factoryCache, commands);
  } catch (error) {
    throw new SetupStop(downloadMessage(error), 'preparation');
  }
  await replaceMarkedDownload(stateDirectory, saved.downloadMarker, checkout);
  await installArchonDependencies(commands);
  await ensureBrowser(commands, config, output);
  const marker = join(checkout, FORGE_INSTALL_FILE);
  if (!(await pathExists(marker))) await onFileError(SETTINGS_MESSAGE, 'settings', () => writePrivateJson(marker, { repository }));
  try {
    await commands.run(python, [join(factoryCache, 'bin/factory.py'), ...initArguments(commands)], { cwd: checkout });
  } catch {
    throw new SetupStop(INITIALIZATION_MESSAGE, 'initialization');
  }
  // Before the Apps exist, so a stop here leaves nothing on the owner's account.
  try {
    await commands.run(python, ['factory/consumer.py', 'doctor'], { cwd: checkout });
  } catch (error) {
    const result = finalCheckResult(`${error?.stderr ?? ''}\n${error?.stdout ?? ''}`);
    if (result.replaceDownload) await markDownloadForReplacement(stateDirectory, checkout);
    throw new SetupStop(result.message, 'final-check');
  }
  try {
    await createApps({ repository, stateDirectory, credentialDirectory, checkout, gh: commands.names?.gh ?? 'gh', github, output, progress, prompt, saved: saved.apps });
  } catch (error) {
    throw appsStop(error, progress);
  }

  const missionFile = join(checkout, 'MISSION.md');
  const { purpose, users } = await missionAnswers(missionPath, saved, prompt, {
    draft: options.draftMission && (() => options.draftMission({ repository, checkout })), output
  });
  await recordMission(missionFile, purpose, users, repository);
  // The factory's own setup (lib/factory-setup.mjs, passed by the command): its AI, what the project must never
  // become, its journeys and checks, pushed to GitHub. Each part it finished is kept, so a rerun picks up after it.
  if (options.factorySetup) {
    await options.factorySetup({ repository, checkout, agent, agentName, stateDirectory, commands, prompt, output, config });
  }
  const releaseCost = releaseCostMessage(agent, agentName, config.releaseCost);
  // A finished record setup cannot read stays as it is; every run then sets the project up again and completes.
  if (saved.registration.state !== 'unreadable') {
    await onFileError(REGISTRATION_MESSAGE, 'registration',
      () => writePrivateJson(registrationPath, { repository, checkout, completed: true, agent }));
  }
  output(`Setup is complete for ${repository}. Automatic work is off. ${releaseCost} ${readySentence(repository)}`);
  return { completed: true, checkout, agent };
}
