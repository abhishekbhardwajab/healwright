# Run your test scripts on healwright from the IDE

`healwright run-scripts` sends the project you have open (as it is on disk) to a
healwright studio, runs it with a script suite's settings, and streams the output
back. See [docs/SCRIPTS.md](../../docs/SCRIPTS.md#from-your-ide-run-the-scripts-you-have-open).

1. Install the CLI once (it needs Node.js 20+): `npm install -g <healwright checkout or git URL>`.
2. Copy [`healwright.json`](healwright.json) to your project root as `.healwright.json` and fill in
   the studio address and suite name.
3. Set `HEALWRIGHT_TOKEN` to an API token from the studio (Team page).
4. Add the IDE set-up:
   - VS Code: copy [`vscode/tasks.json`](vscode/tasks.json) to `.vscode/tasks.json`
     (and optionally the shortcuts from [`vscode/keybindings.json`](vscode/keybindings.json)).
   - IntelliJ IDEA / PyCharm / WebStorm / Rider: copy
     [`jetbrains/healwright_run_all.run.xml`](jetbrains/healwright_run_all.run.xml) to `.run/`,
     and [`jetbrains/External Tools.xml`](jetbrains/External%20Tools.xml) to the IDE's `tools/`
     folder for "run this file" on right-click.

Try it first with `healwright run-scripts --dry-run`: it lists the files that would be sent.
