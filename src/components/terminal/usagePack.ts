// Built-in command usage pack (fallback knowledge, never presented as a fact
// measured on the device). It carries only what ghost parameter completion
// needs: flag tables (token, note, whether a value follows, exclusive groups)
// and a handful of common whole-line templates. No full `--help` text lives
// here — that belongs to the device/cache side.
//
// Scope follows task/plans/GHOST-PARAM-COMPLETION-PLAN.md: commands with
// subcommands or enough flag combinations to be worth remembering. Entries are
// additive; an unknown command still gets flags learned from history.

import type { UsageCommandDef } from './commandUsage'

export const BUILTIN_USAGE_PACK: readonly UsageCommandDef[] = [
  {
    command: 'git',
    flags: [
      { token: '--version', description: 'Show git version' },
      { token: '--help', description: 'Show help' },
    ],
    subcommands: {
      status: {
        flags: [
          { token: '--short', description: 'Short format' },
          { token: '-s', description: 'Short format' },
          { token: '--branch', description: 'Show branch and tracking info' },
          { token: '-b', description: 'Show branch and tracking info' },
          { token: '--porcelain', description: 'Machine-readable output' },
          { token: '--untracked-files', description: 'Show untracked files', takesValue: true },
          { token: '-u', description: 'Show untracked files', takesValue: true },
        ],
        templates: [
          'git status -sb',
          'git status --short --branch',
          'git status --porcelain',
          'git status --short',
        ],
      },
      log: {
        flags: [
          { token: '--oneline', description: 'One line per commit' },
          { token: '--graph', description: 'Draw the commit graph' },
          { token: '--decorate', description: 'Show refs next to commits' },
          { token: '--all', description: 'Show all refs' },
          { token: '--stat', description: 'Show diffstat' },
          { token: '--patch', description: 'Show patches' },
          { token: '-p', description: 'Show patches' },
          { token: '-n', description: 'Limit number of commits', takesValue: true },
          { token: '--author', description: 'Filter by author', takesValue: true },
          { token: '--since', description: 'Show commits after a date', takesValue: true },
        ],
        templates: [
          'git log --oneline --graph --decorate --all',
          'git log --oneline -n 10',
          'git log --stat',
          'git log --oneline',
        ],
      },
      diff: {
        flags: [
          { token: '--staged', description: 'Show staged changes' },
          { token: '--cached', description: 'Show staged changes' },
          { token: '--stat', description: 'Show diffstat' },
          { token: '--name-only', description: 'Show changed file names only' },
          { token: '--word-diff', description: 'Highlight word changes' },
          { token: '--color-words', description: 'Word-level colored diff' },
        ],
        templates: [
          'git diff --stat',
          'git diff --staged',
          'git diff --name-only HEAD~1',
          'git diff --word-diff',
        ],
      },
      rebase: {
        flags: [
          { token: '--interactive', description: 'Interactive rebase' },
          { token: '-i', description: 'Interactive rebase' },
          { token: '--autosquash', description: 'Auto-squash fixup commits' },
          { token: '--autostash', description: 'Stash changes before rebasing' },
          { token: '--continue', description: 'Continue an interrupted rebase' },
          { token: '--abort', description: 'Abort the rebase' },
          { token: '--onto', description: 'Place commits onto a new base', takesValue: true },
          { token: '-x', description: 'Run a command after each commit', takesValue: true },
        ],
        templates: [
          'git rebase -i --autosquash HEAD~3',
          'git rebase -i HEAD~3',
          'git rebase --continue',
          'git rebase --abort',
        ],
      },
      commit: {
        flags: [
          { token: '--message', description: 'Commit message', takesValue: true },
          { token: '-m', description: 'Commit message', takesValue: true },
          { token: '--all', description: 'Stage all modified tracked files' },
          { token: '-a', description: 'Stage all modified tracked files' },
          { token: '--amend', description: 'Amend the previous commit' },
          { token: '--no-edit', description: 'Reuse the previous message' },
          { token: '--allow-empty', description: 'Allow an empty commit' },
          { token: '--signoff', description: 'Add Signed-off-by trailer' },
          {
            token: '--cleanup',
            description: 'Cleanup mode',
            takesValue: true,
            values: ['strip', 'whitespace', 'verbatim', 'scissors', 'default'],
          },
        ],
        templates: [
          'git commit -m "message"',
          'git commit --amend --no-edit',
          'git commit --amend',
          'git commit -am "message"',
        ],
      },
      branch: {
        flags: [
          { token: '--all', description: 'List all branches' },
          { token: '-a', description: 'List all branches' },
          { token: '--delete', description: 'Delete a branch' },
          { token: '-d', description: 'Delete a branch' },
          { token: '-D', description: 'Force-delete a branch' },
          { token: '--remotes', description: 'List remote branches' },
          { token: '-r', description: 'List remote branches' },
          { token: '--verbose', description: 'Show details' },
          { token: '-v', description: 'Show details' },
          { token: '--move', description: 'Rename a branch' },
          { token: '-m', description: 'Rename a branch' },
          { token: '--set-upstream-to', description: 'Set upstream branch', takesValue: true },
          { token: '-u', description: 'Set upstream branch', takesValue: true },
        ],
        templates: [
          'git branch -a',
          'git branch -d feature',
          'git branch -vv',
          'git branch -D feature',
        ],
      },
      stash: {
        flags: [
          { token: '--include-untracked', description: 'Include untracked files' },
          { token: '-u', description: 'Include untracked files' },
          { token: '--staged', description: 'Stash staged changes only' },
          { token: '--patch', description: 'Interactively select hunks' },
          { token: '-p', description: 'Interactively select hunks' },
        ],
        templates: ['git stash', 'git stash list', 'git stash pop', 'git stash push -m wip'],
      },
      'stash push': {
        flags: [
          { token: '--message', description: 'Stash message', takesValue: true },
          { token: '-m', description: 'Stash message', takesValue: true },
          { token: '--include-untracked', description: 'Include untracked files' },
          { token: '-u', description: 'Include untracked files' },
        ],
        templates: ['git stash push -m wip', 'git stash push -u'],
      },
      push: {
        flags: [
          { token: '--set-upstream', description: 'Set upstream branch' },
          { token: '-u', description: 'Set upstream branch' },
          { token: '--force-with-lease', description: 'Force push safely' },
          { token: '--tags', description: 'Push tags' },
          { token: '--follow-tags', description: 'Push reachable annotated tags' },
          { token: '--force', description: 'Force push' },
        ],
        templates: [
          'git push -u origin main',
          'git push --follow-tags',
          'git push --force-with-lease',
        ],
      },
      pull: {
        flags: [
          { token: '--rebase', description: 'Rebase instead of merge' },
          { token: '--ff-only', description: 'Fast-forward only' },
          { token: '--autostash', description: 'Stash before pulling' },
        ],
        templates: ['git pull --rebase', 'git pull --ff-only', 'git pull --autostash'],
      },
      fetch: {
        flags: [
          { token: '--all', description: 'Fetch all remotes' },
          { token: '--prune', description: 'Prune deleted remote refs' },
          { token: '-p', description: 'Prune deleted remote refs' },
        ],
        templates: ['git fetch --all --prune', 'git fetch --all', 'git fetch -p'],
      },
      clean: {
        flags: [
          { token: '--dry-run', description: 'Show what would be removed' },
          { token: '-n', description: 'Show what would be removed' },
          { token: '--force', description: 'Actually remove files' },
          { token: '-f', description: 'Actually remove files' },
          { token: '-d', description: 'Include directories' },
          { token: '-x', description: 'Include ignored files' },
        ],
        templates: ['git clean -nfd', 'git clean -fd', 'git clean -fdx'],
      },
      switch: {
        flags: [
          { token: '--create', description: 'Create and switch to a new branch', takesValue: true },
          { token: '-c', description: 'Create and switch to a new branch', takesValue: true },
          { token: '--detach', description: 'Detach HEAD' },
          { token: '-d', description: 'Detach HEAD' },
          { token: '--force', description: 'Force the switch' },
          { token: '-f', description: 'Force the switch' },
        ],
        templates: ['git switch -c feature', 'git switch main', 'git switch -d HEAD~1'],
      },
      checkout: {
        flags: [
          { token: '-b', description: 'Create and checkout a new branch', takesValue: true },
          { token: '--ours', description: 'Take our side of conflicts' },
          { token: '--theirs', description: 'Take their side of conflicts' },
        ],
        templates: ['git checkout -b feature', 'git checkout -- .', 'git checkout main'],
      },
      reset: {
        flags: [
          {
            token: '--soft',
            description: 'Move HEAD only, keep staged',
            exclusiveGroup: 'reset-mode',
          },
          { token: '--mixed', description: 'Reset index and HEAD', exclusiveGroup: 'reset-mode' },
          { token: '--hard', description: 'Discard everything', exclusiveGroup: 'reset-mode' },
          { token: '--keep', description: 'Keep local changes', exclusiveGroup: 'reset-mode' },
          {
            token: '--merge',
            description: 'Carry local changes across',
            exclusiveGroup: 'reset-mode',
          },
        ],
        templates: [
          'git reset --soft HEAD~1',
          'git reset --hard HEAD',
          'git reset --hard origin/main',
          'git reset --mixed HEAD',
        ],
      },
      'cherry-pick': {
        flags: [
          { token: '--no-commit', description: 'Apply without committing' },
          { token: '-n', description: 'Apply without committing' },
          { token: '--continue', description: 'Continue cherry-pick' },
          { token: '--abort', description: 'Abort cherry-pick' },
        ],
        templates: ['git cherry-pick --continue', 'git cherry-pick --abort', 'git cherry-pick -n'],
      },
    },
  },
  {
    command: 'docker',
    flags: [
      { token: '--version', description: 'Show Docker version' },
      { token: '--help', description: 'Show help' },
    ],
    subcommands: {
      run: {
        flags: [
          { token: '--detach', description: 'Run in background' },
          { token: '-d', description: 'Run in background' },
          { token: '--interactive', description: 'Keep stdin open' },
          { token: '-i', description: 'Keep stdin open' },
          { token: '--tty', description: 'Allocate a pseudo-TTY' },
          { token: '-t', description: 'Allocate a pseudo-TTY' },
          { token: '--rm', description: 'Remove container on exit' },
          { token: '--name', description: 'Container name', takesValue: true },
          { token: '--publish', description: 'Publish a port', takesValue: true },
          { token: '-p', description: 'Publish a port', takesValue: true },
          { token: '--volume', description: 'Mount a volume', takesValue: true },
          { token: '-v', description: 'Mount a volume', takesValue: true },
          { token: '--env', description: 'Set an env var', takesValue: true },
          { token: '-e', description: 'Set an env var', takesValue: true },
          { token: '--network', description: 'Join a network', takesValue: true },
          {
            token: '--restart',
            description: 'Restart policy',
            takesValue: true,
            values: ['no', 'always', 'on-failure', 'unless-stopped'],
          },
          { token: '--user', description: 'Run as user', takesValue: true },
          { token: '-u', description: 'Run as user', takesValue: true },
          { token: '--workdir', description: 'Working directory', takesValue: true },
          { token: '-w', description: 'Working directory', takesValue: true },
          { token: '--entrypoint', description: 'Override entrypoint', takesValue: true },
        ],
        templates: [
          'docker run -d --name app nginx',
          'docker run --rm -it alpine sh',
          'docker run -d -p 8080:80 nginx',
          'docker run --rm -v /data:/work -w /work alpine sh',
        ],
      },
      ps: {
        flags: [
          { token: '--all', description: 'Show all containers' },
          { token: '-a', description: 'Show all containers' },
          { token: '--quiet', description: 'Container IDs only' },
          { token: '-q', description: 'Container IDs only' },
          { token: '--format', description: 'Format output', takesValue: true },
          { token: '--no-trunc', description: 'Do not truncate output' },
          { token: '--filter', description: 'Filter containers', takesValue: true },
          { token: '-f', description: 'Filter containers', takesValue: true },
        ],
        templates: ['docker ps -a', 'docker ps -aq', 'docker ps --format "{{.Names}}"'],
      },
      exec: {
        flags: [
          { token: '--interactive', description: 'Keep stdin open' },
          { token: '-i', description: 'Keep stdin open' },
          { token: '--tty', description: 'Allocate a pseudo-TTY' },
          { token: '-t', description: 'Allocate a pseudo-TTY' },
          { token: '--user', description: 'Run as user', takesValue: true },
          { token: '-u', description: 'Run as user', takesValue: true },
          { token: '--workdir', description: 'Working directory', takesValue: true },
          { token: '-w', description: 'Working directory', takesValue: true },
          { token: '--env', description: 'Set an env var', takesValue: true },
          { token: '-e', description: 'Set an env var', takesValue: true },
        ],
        templates: ['docker exec -it container sh', 'docker exec -it container bash'],
      },
      build: {
        flags: [
          { token: '--tag', description: 'Name and tag the image', takesValue: true },
          { token: '-t', description: 'Name and tag the image', takesValue: true },
          { token: '--file', description: 'Dockerfile path', takesValue: true },
          { token: '-f', description: 'Dockerfile path', takesValue: true },
          { token: '--no-cache', description: 'Do not use build cache' },
          { token: '--platform', description: 'Target platform', takesValue: true },
          { token: '--build-arg', description: 'Build-time variable', takesValue: true },
          { token: '--target', description: 'Build stage target', takesValue: true },
        ],
        templates: [
          'docker build -t image:latest .',
          'docker build --no-cache -t image:latest .',
          'docker build -f Dockerfile.dev -t image:dev .',
        ],
      },
      logs: {
        flags: [
          { token: '--follow', description: 'Follow log output' },
          { token: '-f', description: 'Follow log output' },
          { token: '--tail', description: 'Number of lines from the end', takesValue: true },
          { token: '--since', description: 'Show logs since a timestamp', takesValue: true },
          { token: '--timestamps', description: 'Show timestamps' },
          { token: '-t', description: 'Show timestamps' },
        ],
        templates: ['docker logs -f --tail 100 container', 'docker logs -f container'],
      },
      images: {
        flags: [
          { token: '--all', description: 'Show all images' },
          { token: '-a', description: 'Show all images' },
          { token: '--quiet', description: 'Image IDs only' },
          { token: '-q', description: 'Image IDs only' },
          { token: '--format', description: 'Format output', takesValue: true },
        ],
        templates: ['docker images', 'docker images -a'],
      },
      rm: {
        flags: [
          { token: '--force', description: 'Force remove' },
          { token: '-f', description: 'Force remove' },
          { token: '--volumes', description: 'Remove anonymous volumes' },
          { token: '-v', description: 'Remove anonymous volumes' },
        ],
        templates: ['docker rm -f container', 'docker rm container'],
      },
      rmi: {
        flags: [
          { token: '--force', description: 'Force remove' },
          { token: '-f', description: 'Force remove' },
        ],
        templates: ['docker rmi image', 'docker rmi -f image'],
      },
      inspect: {
        flags: [
          { token: '--format', description: 'Format output', takesValue: true },
          { token: '-f', description: 'Format output', takesValue: true },
          { token: '--type', description: 'Object type', takesValue: true },
        ],
        templates: ['docker inspect container'],
      },
      'compose up': {
        flags: [
          { token: '--detach', description: 'Run in background' },
          { token: '-d', description: 'Run in background' },
          { token: '--build', description: 'Build images before starting' },
          { token: '--remove-orphans', description: 'Remove obsolete containers' },
          { token: '--force-recreate', description: 'Recreate containers' },
        ],
        templates: ['docker compose up -d', 'docker compose up -d --build', 'docker compose up'],
      },
      'compose ps': {
        flags: [
          { token: '--all', description: 'Show all services' },
          { token: '-a', description: 'Show all services' },
          { token: '--quiet', description: 'Service names only' },
          { token: '-q', description: 'Service names only' },
          { token: '--services', description: 'Show services only' },
        ],
        templates: ['docker compose ps', 'docker compose ps -a'],
      },
      'compose logs': {
        flags: [
          { token: '--follow', description: 'Follow log output' },
          { token: '-f', description: 'Follow log output' },
          { token: '--tail', description: 'Number of lines from the end', takesValue: true },
        ],
        templates: ['docker compose logs -f', 'docker compose logs -f --tail 100'],
      },
      'compose down': {
        flags: [
          { token: '--volumes', description: 'Remove named volumes' },
          { token: '-v', description: 'Remove named volumes' },
          { token: '--remove-orphans', description: 'Remove obsolete containers' },
        ],
        templates: [
          'docker compose down',
          'docker compose down -v',
          'docker compose down --remove-orphans',
        ],
      },
      'compose exec': {
        flags: [
          { token: '--user', description: 'Run as user', takesValue: true },
          { token: '-u', description: 'Run as user', takesValue: true },
          { token: '--workdir', description: 'Working directory', takesValue: true },
          { token: '-w', description: 'Working directory', takesValue: true },
        ],
        templates: ['docker compose exec app sh', 'docker compose exec app bash'],
      },
      'compose build': {
        flags: [
          { token: '--no-cache', description: 'Do not use cache' },
          {
            token: '--pull',
            description: 'Pull image policy',
            takesValue: true,
            values: ['always', 'missing', 'never'],
          },
        ],
        templates: ['docker compose build', 'docker compose build --no-cache'],
      },
    },
  },
  {
    command: 'kubectl',
    subcommands: {
      get: {
        flags: [
          { token: '--all-namespaces', description: 'Across all namespaces' },
          { token: '-A', description: 'Across all namespaces' },
          { token: '--namespace', description: 'Target namespace', takesValue: true },
          { token: '-n', description: 'Target namespace', takesValue: true },
          {
            token: '--output',
            description: 'Output format',
            takesValue: true,
            values: ['json', 'yaml', 'name', 'wide'],
          },
          {
            token: '-o',
            description: 'Output format',
            takesValue: true,
            values: ['json', 'yaml', 'name', 'wide'],
          },
          { token: '--watch', description: 'Watch for changes' },
          { token: '-w', description: 'Watch for changes' },
          { token: '--show-labels', description: 'Show labels in listing' },
          { token: '--selector', description: 'Label selector', takesValue: true },
          { token: '-l', description: 'Label selector', takesValue: true },
        ],
        templates: [
          'kubectl get pods -A',
          'kubectl get pods -n default',
          'kubectl get pods -o wide',
          'kubectl get all -A',
        ],
      },
      apply: {
        flags: [
          { token: '--filename', description: 'Manifest file or directory', takesValue: true },
          { token: '-f', description: 'Manifest file or directory', takesValue: true },
          { token: '--namespace', description: 'Target namespace', takesValue: true },
          { token: '-n', description: 'Target namespace', takesValue: true },
          { token: '--dry-run', description: 'Dry run mode', takesValue: true },
        ],
        templates: ['kubectl apply -f deployment.yaml', 'kubectl apply -f .'],
      },
      logs: {
        flags: [
          { token: '--follow', description: 'Follow log output' },
          { token: '-f', description: 'Follow log output' },
          { token: '--namespace', description: 'Target namespace', takesValue: true },
          { token: '-n', description: 'Target namespace', takesValue: true },
          { token: '--container', description: 'Container name', takesValue: true },
          { token: '-c', description: 'Container name', takesValue: true },
          { token: '--tail', description: 'Lines from the end', takesValue: true },
          { token: '--previous', description: 'Previous container instance' },
          { token: '-p', description: 'Previous container instance' },
        ],
        templates: ['kubectl logs -f pod', 'kubectl logs -f -n default pod'],
      },
      exec: {
        flags: [
          { token: '--stdin', description: 'Pass stdin to the container' },
          { token: '-i', description: 'Pass stdin to the container' },
          { token: '--tty', description: 'Allocate a TTY' },
          { token: '-t', description: 'Allocate a TTY' },
          { token: '--namespace', description: 'Target namespace', takesValue: true },
          { token: '-n', description: 'Target namespace', takesValue: true },
          { token: '--container', description: 'Container name', takesValue: true },
          { token: '-c', description: 'Container name', takesValue: true },
        ],
        templates: [
          'kubectl exec -it pod -- sh',
          'kubectl exec -it pod -- bash',
          'kubectl exec -it -n default pod -- sh',
        ],
      },
      describe: {
        flags: [
          { token: '--namespace', description: 'Target namespace', takesValue: true },
          { token: '-n', description: 'Target namespace', takesValue: true },
          { token: '--selector', description: 'Label selector', takesValue: true },
          { token: '-l', description: 'Label selector', takesValue: true },
        ],
        templates: ['kubectl describe pod pod', 'kubectl describe pod -n default pod'],
      },
      delete: {
        flags: [
          { token: '--namespace', description: 'Target namespace', takesValue: true },
          { token: '-n', description: 'Target namespace', takesValue: true },
          { token: '--filename', description: 'Manifest file or directory', takesValue: true },
          { token: '-f', description: 'Manifest file or directory', takesValue: true },
          { token: '--force', description: 'Force deletion' },
          { token: '--grace-period', description: 'Seconds before deletion', takesValue: true },
        ],
        templates: [
          'kubectl delete pod pod',
          'kubectl delete -f deployment.yaml',
          'kubectl delete pod pod -n default',
        ],
      },
    },
  },
  {
    command: 'npm',
    templates: ['npm install', 'npm run build', 'npm run dev', 'npm test'],
    subcommands: {
      install: {
        flags: [
          { token: '--save-dev', description: 'Add to devDependencies' },
          { token: '-D', description: 'Add to devDependencies' },
          { token: '--global', description: 'Install globally' },
          { token: '-g', description: 'Install globally' },
          { token: '--production', description: 'Skip devDependencies' },
          { token: '--legacy-peer-deps', description: 'Ignore peer dependency conflicts' },
          { token: '--frozen-lockfile', description: 'Fail if lockfile needs updating' },
        ],
        templates: ['npm install', 'npm install --save-dev pkg', 'npm install -g pkg'],
      },
      run: {
        flags: [{ token: '--if-present', description: 'Do not fail when script is missing' }],
        templates: ['npm run build', 'npm run dev', 'npm run test'],
      },
    },
  },
  {
    command: 'pnpm',
    templates: ['pnpm install', 'pnpm run build', 'pnpm run dev'],
    subcommands: {
      install: {
        flags: [
          { token: '--save-dev', description: 'Add to devDependencies' },
          { token: '-D', description: 'Add to devDependencies' },
          { token: '--global', description: 'Install globally' },
          { token: '-g', description: 'Install globally' },
          { token: '--frozen-lockfile', description: 'Fail if lockfile needs updating' },
          { token: '--filter', description: 'Filter workspace packages', takesValue: true },
        ],
        templates: ['pnpm install', 'pnpm install --frozen-lockfile', 'pnpm install --filter pkg'],
      },
      add: {
        flags: [
          { token: '--save-dev', description: 'Add to devDependencies' },
          { token: '-D', description: 'Add to devDependencies' },
          { token: '--global', description: 'Install globally' },
          { token: '-g', description: 'Install globally' },
          { token: '--filter', description: 'Filter workspace packages', takesValue: true },
        ],
        templates: ['pnpm add -D pkg', 'pnpm add pkg'],
      },
      run: {
        flags: [],
        templates: ['pnpm run build', 'pnpm run dev'],
      },
    },
  },
  {
    command: 'cargo',
    subcommands: {
      build: {
        flags: [
          { token: '--release', description: 'Build optimized artifacts' },
          { token: '--all-features', description: 'Activate all features' },
          { token: '--all-targets', description: 'Build all targets' },
          { token: '--workspace', description: 'Build the whole workspace' },
          { token: '--offline', description: 'Do not access the network' },
          { token: '--target', description: 'Target triple', takesValue: true },
          {
            token: '--features',
            description: 'Space or comma separated features',
            takesValue: true,
          },
          { token: '--jobs', description: 'Parallel jobs', takesValue: true },
          { token: '-j', description: 'Parallel jobs', takesValue: true },
        ],
        templates: [
          'cargo build --release',
          'cargo build --all-features',
          'cargo build --workspace',
        ],
      },
      run: {
        flags: [
          { token: '--release', description: 'Run optimized artifacts' },
          { token: '--bin', description: 'Binary target', takesValue: true },
          { token: '--example', description: 'Example target', takesValue: true },
          { token: '--features', description: 'Features to activate', takesValue: true },
        ],
        templates: ['cargo run --bin app', 'cargo run --release', 'cargo run'],
      },
      test: {
        flags: [
          { token: '--release', description: 'Test optimized artifacts' },
          { token: '--all', description: 'Test all targets' },
          { token: '--all-features', description: 'Activate all features' },
          { token: '--lib', description: 'Test library target' },
          { token: '--workspace', description: 'Test the whole workspace' },
          { token: '--nocapture', description: 'Do not capture stdout' },
          { token: '--package', description: 'Package to test', takesValue: true },
          { token: '-p', description: 'Package to test', takesValue: true },
        ],
        templates: ['cargo test --all', 'cargo test --workspace', 'cargo test -- --nocapture'],
      },
      check: {
        flags: [
          { token: '--all-targets', description: 'Check all targets' },
          { token: '--all-features', description: 'Activate all features' },
          { token: '--workspace', description: 'Check whole workspace' },
          { token: '--release', description: 'Check optimized profile' },
        ],
        templates: ['cargo check --all-targets', 'cargo check --workspace'],
      },
      clippy: {
        flags: [
          { token: '--all-targets', description: 'Lint all targets' },
          { token: '--all-features', description: 'Activate all features' },
          { token: '--workspace', description: 'Lint whole workspace' },
          { token: '--fix', description: 'Automatically apply suggestions' },
          { token: '--deny', description: 'Deny a lint', takesValue: true },
          { token: '-D', description: 'Deny a lint', takesValue: true },
        ],
        templates: ['cargo clippy --all-targets --all-features', 'cargo clippy --all-targets'],
      },
      fmt: {
        flags: [
          { token: '--check', description: 'Check formatting without writing' },
          { token: '--all', description: 'Format all packages' },
          { token: '--verbose', description: 'Verbose output' },
        ],
        templates: ['cargo fmt --all', 'cargo fmt --check'],
      },
      doc: {
        flags: [
          { token: '--open', description: 'Open docs in the browser' },
          { token: '--no-deps', description: 'Do not document dependencies' },
          { token: '--workspace', description: 'Document whole workspace' },
        ],
        templates: ['cargo doc --no-deps --open', 'cargo doc --open'],
      },
      add: {
        flags: [
          { token: '--dev', description: 'Add as dev-dependency' },
          { token: '--build', description: 'Add as build-dependency' },
          { token: '--target', description: 'Target cfg', takesValue: true },
          { token: '--features', description: 'Features to enable', takesValue: true },
        ],
        templates: ['cargo add pkg', 'cargo add --dev pkg'],
      },
      install: {
        flags: [
          { token: '--locked', description: 'Require Cargo.lock unchanged' },
          { token: '--force', description: 'Force reinstall' },
          { token: '--root', description: 'Install root directory', takesValue: true },
          { token: '--path', description: 'Local path to install', takesValue: true },
        ],
        templates: ['cargo install --path .', 'cargo install --locked pkg'],
      },
    },
  },
  {
    command: 'systemctl',
    flags: [
      { token: '--user', description: 'Talk to the user service manager' },
      { token: '--system', description: 'Talk to the system service manager' },
      { token: '--no-pager', description: 'Do not pipe output into a pager' },
      { token: '--now', description: 'Also start/stop immediately' },
      { token: '--all', description: 'Show all units' },
    ],
    templates: ['systemctl status nginx', 'systemctl daemon-reload'],
    subcommands: {
      status: {
        flags: [{ token: '--no-pager', description: 'Do not pipe output into a pager' }],
        templates: ['systemctl status nginx', 'systemctl status --no-pager nginx'],
      },
      start: { flags: [], templates: ['systemctl start nginx'] },
      stop: { flags: [], templates: ['systemctl stop nginx'] },
      restart: { flags: [], templates: ['systemctl restart nginx'] },
      reload: { flags: [], templates: ['systemctl reload nginx'] },
      enable: {
        flags: [{ token: '--now', description: 'Also start the unit immediately' }],
        templates: ['systemctl enable --now nginx', 'systemctl enable nginx'],
      },
      disable: {
        flags: [{ token: '--now', description: 'Also stop the unit immediately' }],
        templates: ['systemctl disable --now nginx', 'systemctl disable nginx'],
      },
      'list-units': {
        flags: [
          { token: '--all', description: 'Show loaded but inactive units too' },
          { token: '--type', description: 'Unit type filter', takesValue: true },
          { token: '--state', description: 'Unit state filter', takesValue: true },
          { token: '--full', description: 'Do not ellipsize unit names' },
          { token: '-l', description: 'Do not ellipsize unit names' },
        ],
        templates: [
          'systemctl list-units --type service --all',
          'systemctl list-units --state running',
        ],
      },
      'daemon-reload': { flags: [], templates: ['systemctl daemon-reload'] },
    },
  },
  {
    command: 'ssh',
    flags: [
      { token: '--identity', description: 'Identity file', takesValue: true },
      { token: '-i', description: 'Identity file', takesValue: true },
      { token: '-p', description: 'Remote port', takesValue: true },
      { token: '-J', description: 'Jump hosts', takesValue: true },
      { token: '-L', description: 'Local forward', takesValue: true },
      { token: '-R', description: 'Remote forward', takesValue: true },
      { token: '-D', description: 'Dynamic SOCKS forward', takesValue: true },
      { token: '-o', description: 'SSH option', takesValue: true },
      { token: '-N', description: 'Do not execute a remote command' },
      { token: '-f', description: 'Go to background' },
      { token: '-T', description: 'Disable pseudo-terminal allocation' },
      { token: '-v', description: 'Verbose output' },
      { token: '-vv', description: 'Very verbose output' },
    ],
    templates: [
      'ssh -i ~/.ssh/id_ed25519 user@host',
      'ssh -J bastion user@host',
      'ssh -p 2222 user@host',
      'ssh -L 8080:localhost:80 user@host',
    ],
  },
  {
    command: 'tar',
    flags: [
      { token: '--create', description: 'Create an archive', exclusiveGroup: 'tar-mode' },
      { token: '-c', description: 'Create an archive', exclusiveGroup: 'tar-mode' },
      { token: '--extract', description: 'Extract an archive', exclusiveGroup: 'tar-mode' },
      { token: '-x', description: 'Extract an archive', exclusiveGroup: 'tar-mode' },
      { token: '--list', description: 'List archive contents', exclusiveGroup: 'tar-mode' },
      { token: '-t', description: 'List archive contents', exclusiveGroup: 'tar-mode' },
      { token: '--gzip', description: 'Filter through gzip' },
      { token: '-z', description: 'Filter through gzip' },
      { token: '--bzip2', description: 'Filter through bzip2' },
      { token: '-j', description: 'Filter through bzip2' },
      { token: '--xz', description: 'Filter through xz' },
      { token: '-J', description: 'Filter through xz' },
      { token: '--verbose', description: 'List files as they are processed' },
      { token: '-v', description: 'List files as they are processed' },
      { token: '--file', description: 'Archive file name', takesValue: true },
      { token: '-f', description: 'Archive file name', takesValue: true },
      { token: '--directory', description: 'Change to directory', takesValue: true },
      { token: '-C', description: 'Change to directory', takesValue: true },
      { token: '--exclude', description: 'Exclude a pattern', takesValue: true },
    ],
    templates: [
      'tar -czvf archive.tar.gz dir',
      'tar -xzvf archive.tar.gz',
      'tar -xzvf archive.tar.gz -C /tmp',
      'tar -tzvf archive.tar.gz',
    ],
  },
  {
    command: 'rsync',
    flags: [
      { token: '--archive', description: 'Archive mode' },
      { token: '-a', description: 'Archive mode' },
      { token: '--verbose', description: 'Verbose output' },
      { token: '-v', description: 'Verbose output' },
      { token: '--compress', description: 'Compress during transfer' },
      { token: '-z', description: 'Compress during transfer' },
      { token: '--human-readable', description: 'Readable numbers' },
      { token: '-h', description: 'Readable numbers' },
      { token: '--progress', description: 'Show transfer progress' },
      { token: '-P', description: 'Partial files and progress' },
      { token: '--delete', description: 'Delete extraneous destination files' },
      { token: '--dry-run', description: 'Show what would be done' },
      { token: '-n', description: 'Show what would be done' },
      { token: '--exclude', description: 'Exclude matching files', takesValue: true },
      { token: '--exclude-from', description: 'Read exclude patterns from file', takesValue: true },
      { token: '-e', description: 'Remote shell command', takesValue: true },
    ],
    templates: [
      'rsync -avzh src/ user@host:/dest/',
      'rsync -avz --delete src/ user@host:/dest/',
      'rsync -avz --dry-run src/ dest/',
    ],
  },
  {
    // cmd.exe built-ins use `/Flag` tokens; matched only in Windows mode.
    command: 'dir',
    flags: [
      {
        token: '/a',
        description: 'Filter by attributes',
        takesValue: true,
        values: ['d', 'h', 's', 'a', 'r', '-d', '-h', '-s', '-a'],
      },
      { token: '/b', description: 'Bare format' },
      { token: '/s', description: 'Recurse into subdirectories' },
      {
        token: '/o',
        description: 'Sort order',
        takesValue: true,
        values: ['n', 's', 'e', 'd', 'g', '-n', '-s', '-e', '-d', '-g'],
      },
      { token: '/w', description: 'Wide format' },
      { token: '/p', description: 'Pause after each page' },
      { token: '/q', description: 'Show owner information' },
    ],
    templates: ['dir /s /b', 'dir /a:d', 'dir /o:n /w'],
  },
  {
    command: 'copy',
    flags: [
      { token: '/y', description: 'Suppress overwrite confirmation' },
      { token: '/v', description: 'Verify copied files' },
      { token: '/b', description: 'Treat as binary file' },
      { token: '/a', description: 'Treat as ASCII text file' },
      { token: '/n', description: 'Short filename when copying' },
    ],
    templates: ['copy /y source dest', 'copy /b file1+file2 out'],
  },
  {
    command: 'xcopy',
    flags: [
      { token: '/s', description: 'Copy directories and subdirectories' },
      { token: '/e', description: 'Include empty subdirectories' },
      { token: '/i', description: 'Assume destination is a directory' },
      { token: '/y', description: 'Suppress overwrite confirmation' },
      { token: '/q', description: 'Quiet mode' },
      { token: '/f', description: 'Show full source and destination names' },
      { token: '/h', description: 'Copy hidden and system files' },
      { token: '/c', description: 'Continue despite errors' },
    ],
    templates: ['xcopy /s /e /i source dest', 'xcopy /s /e /y source dest'],
  },
  {
    command: 'robocopy',
    flags: [
      { token: '/e', description: 'Copy subdirectories including empty ones' },
      { token: '/s', description: 'Copy subdirectories' },
      { token: '/z', description: 'Restartable mode' },
      { token: '/mir', description: 'Mirror a directory tree' },
      { token: '/move', description: 'Move files and directories' },
      { token: '/purge', description: 'Delete destination files no longer present' },
      { token: '/np', description: 'No progress output' },
      { token: '/r', description: 'Retry count', takesValue: true },
      { token: '/w', description: 'Wait between retries', takesValue: true },
    ],
    templates: ['robocopy src dest /e', 'robocopy src dest /mir', 'robocopy src dest /e /z'],
  },
]
