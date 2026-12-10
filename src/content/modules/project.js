"use strict";

Object.assign(Zusia, {
	// ---------------------------------------------------------------------
	// Projects: a folder on this computer whose files Claude Code can read, and whose
	// CLAUDE.md it is given, while it answers about the paper. Chosen for each paper.
	// ---------------------------------------------------------------------

	RECENT_PROJECTS: 8,

	// A project's CLAUDE.md is read whole up to this; past it the tail is dropped, with a note.
	PROJECT_MEMORY_CHARS: 40000,
	// Above this many bytes the file is not read at all: the cap above can only be applied to
	// text already in memory, and a project folder is not a place to read a gigabyte from.
	PROJECT_MEMORY_BYTES: 4 * 40000,

	// An archive name as archiveHistory writes them, and nothing else: the names kept in
	// project.json are joined to the paper's folder, and the files read and then removed, so
	// "../x.json" or an absolute path would reach outside it.
	ARCHIVE_NAME: /^chat-[0-9A-Za-z_-]+\.json$/,

	// A folder as the picker returns it: absolute, on any system, with no ".." in it.
	isFolderPath(path) {
		return typeof path === "string" && /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path) && !path.split(/[\\/]/).includes("..");
	},

	// project.json, checked here rather than where it is used, since it can be damaged or edited:
	// - path: the paper's project, "" for none;
	// - chats: by project, the archive of the chat put away when the paper left it;
	// - owners: by archive, the project its chat was held in. No entry: none;
	// - switching: there only while a switch runs, see runProjectSwitch.
	async loadProjectState(dir) {
		let saved = await this.readJSON(OS.Path.join(dir, "project.json"), null);
		let object = value => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
		saved = object(saved);
		let isArchive = name => typeof name === "string" && this.ARCHIVE_NAME.test(name);
		let state = {
			path: this.isFolderPath(saved.path) ? saved.path : "",
			chats: Object.fromEntries(Object.entries(object(saved.chats))
				.filter(([project, name]) => (project === "" || this.isFolderPath(project)) && isArchive(name))),
			owners: Object.fromEntries(Object.entries(object(saved.owners))
				.filter(([name, project]) => isArchive(name) && this.isFolderPath(project))),
		};
		if (saved.switching && typeof saved.switching === "object") {
			state.switching = { archived: isArchive(saved.switching.archived) ? saved.switching.archived : null };
		}
		return state;
	},

	updateProjectState(dir, change) {
		return this.withDirLock(dir, async () => {
			let next = change(await this.loadProjectState(dir));
			await this.writeAtomic(OS.Path.join(dir, "project.json"), JSON.stringify(next, null, 2));
		});
	},

	// Whether an archive is one of the past chats of `project`: held in it, and not waiting to
	// come back with a project. Reopened in another project, a chat would move there.
	isPastChat(state, name, project) {
		return (state.owners[name] || "") === project && !Object.values(state.chats).includes(name);
	},

	// The project's CLAUDE.md, for the system prompt. Read by Zusia, never by Claude Code's
	// own project loader: with the loader come the project's settings, which run commands and
	// widen the reads. "@path" imports are left as they stand, so the file cannot pull in a
	// file of its own choosing; it is one folder's note, nothing more.
	async loadProjectMemory(project) {
		if (!project) {
			return "";
		}
		let path = OS.Path.join(project, "CLAUDE.md");
		try {
			if (!(await OS.File.exists(path))) {
				return "";
			}
			// A project folder can arrive as a paper's code release, symlinks and devices and all,
			// and this read is Zusia's own: nothing in Claude Code stops it. A CLAUDE.md linked to
			// ~/.ssh/id_rsa would put the key in the prompt, and one linked to /dev/zero would
			// never finish being read. Only a plain file, of a size worth reading, is read.
			if (Zotero.File.pathToFile(path).isSymlink()) {
				this.log("project: " + path + " is a symlink, left unread");
				return "";
			}
			let info = await IOUtils.stat(path);
			if (info.type !== "regular") {
				this.log("project: " + path + " is not a plain file (" + info.type + "), left unread");
				return "";
			}
			if (info.size > this.PROJECT_MEMORY_BYTES) {
				this.log("project: " + path + " is " + info.size + " bytes, too large to put in the prompt");
				return "";
			}
			let text = (await Zotero.File.getContentsAsync(path)).trim();
			if (text.length > this.PROJECT_MEMORY_CHARS) {
				text = text.slice(0, this.PROJECT_MEMORY_CHARS).trimEnd() +
					"\n\n[CLAUDE.md continues; the rest was left out to fit.]";
			}
			return text;
		}
		catch (e) {
			this.logError("loadProjectMemory", e);
			return "";
		}
	},

	async loadProject(dir) {
		return (await this.loadProjectState(dir)).path;
	},

	projectName(path) {
		return OS.Path.basename(path.replace(/[\\/]+$/, "")) || path;
	},

	recentProjects() {
		let list = this.getJSONPref("recentProjects", []);
		return Array.isArray(list) ? list.filter(path => typeof path === "string" && path) : [];
	},

	rememberProject(path) {
		let list = [path, ...this.recentProjects().filter(other => other !== path)];
		this.setPref("recentProjects", JSON.stringify(list.slice(0, this.RECENT_PROJECTS)));
	},

	// Each project has its own chat about the paper: the current one is put away, and the
	// one last held in `path` comes back. Agents' sessions belong to the chat put away.
	switchProject(view, path) {
		return this.changeChat(view.ctx.dir, () => this.runProjectSwitch(view, path));
	},

	// All or nothing, over several files: `switching` is noted first, and the one write that
	// replaces it with the new project is what makes the switch. Stopped before that, by an error
	// or by Zotero closing, it is undone, at once or by settleProject.
	async runProjectSwitch(view, path) {
		let { dir } = view.ctx;
		let state = await this.loadProjectState(dir);
		if (state.path === path) {
			return;
		}
		// Read first: an archive that cannot be parsed stops the switch with nothing changed.
		let name = state.chats[path];
		let file = name && OS.Path.join(dir, name);
		let restored = file && (await OS.File.exists(file)) ? JSON.parse(await Zotero.File.getContentsAsync(file)) : null;
		if (restored && !Array.isArray(restored)) {
			throw new Error("The chat saved for this project (" + name + ") is not a conversation.");
		}

		let history = await this.loadHistory(dir);
		let archived = await this.archiveHistory(dir, history);
		try {
			await this.updateProjectState(dir, s => Object.assign(s, { switching: { archived } }));
			await this.saveHistory(dir, restored || []);
			await this.saveSessions(dir, {});
			await this.startMemoryEpoch(dir, history, archived, restored ? { restored: name } : undefined);
			await this.updateProjectState(dir, ({ chats, owners }) => {
				delete chats[path];
				delete chats[state.path];
				if (archived) {
					chats[state.path] = archived;
				}
				return { path, chats, owners };
			});
		}
		catch (e) {
			try {
				if ((await this.loadProjectState(dir)).switching) {
					await this.settleProject(dir);
				}
				else if (archived) {
					await this.removeArchive(dir, archived);
				}
			}
			catch (undoError) {
				// The note is still there: the next use of the chat undoes the switch first.
				this.logError("undoing a project switch", undoError);
			}
			throw e;
		}
		if (restored) {
			// Its chat is the current one again. Left behind, it is only a copy in the same project.
			await this.removeArchive(dir, name).catch(e => this.logError("removing a restored chat", e));
		}
		if (path) {
			this.rememberProject(path);
		}
		for (let root of this.allRoots()) {
			let shown = this._views.get(root);
			if (shown && shown.ctx.dir === dir) {
				shown.project = path;
				this.renderMessages(shown, restored || []);
				this.setBusy(shown, false);
				this.renderProject(root);
			}
		}
	},

	// Undoes a switch that stopped halfway: the chat it was putting away is the current one
	// again. The chat it was bringing back still has its archive, removed only after the switch.
	async settleProject(dir) {
		let { switching } = await this.loadProjectState(dir);
		if (!switching) {
			return;
		}
		let { archived } = switching;
		let file = archived && OS.Path.join(dir, archived);
		let found = file && await OS.File.exists(file);
		// With its archive gone, whatever chat.json holds is kept.
		if (found || !archived) {
			await this.saveHistory(dir, found ? JSON.parse(await Zotero.File.getContentsAsync(file)) : []);
			await this.saveSessions(dir, {});
			await this.startMemoryEpoch(dir, [], null, { restored: archived });
		}
		await this.updateProjectState(dir, ({ path, chats, owners }) => ({ path, chats, owners }));
		if (found) {
			await this.removeArchive(dir, archived);
		}
	},

	// Projects work with Claude Code only, so the button is hidden for the others.
	renderProject(root) {
		let button = root.querySelector(".zs-project-btn");
		if (!button) {
			return;
		}
		let path = this._views.get(root)?.project || "";
		button.hidden = this.getBackend() !== "claude";
		button.setLabel(path ? this.projectName(path) : "Project");
		button.setAttribute("aria-pressed", String(!!path));
		button.title = path
			? "Project: " + path + " — Claude reads its CLAUDE.md and its files"
			: "Answer in the context of a project folder";
	},

	openProjectMenu(root, anchor) {
		let doc = root.ownerDocument;
		let view = this._views.get(root);
		if (!view) {
			return;
		}
		this.openMenu(root, anchor, (menu) => {
			let current = view.project || "";
			let busy = this.paperBusy(view.ctx.dir);
			let choose = (path) => {
				this.closeMenu(root);
				this.changeProject(view, path);
			};
			this.menuSection(doc, menu, "Project for this paper");
			this.menuItem(doc, menu, { label: "No project", desc: "Only the paper", checked: !current, disabled: busy, onSelect: () => choose("") });
			let paths = this.recentProjects();
			if (current && !paths.includes(current)) {
				paths.unshift(current);
			}
			for (let path of paths) {
				this.menuItem(doc, menu, { label: this.projectName(path), desc: path, checked: path === current, disabled: busy, onSelect: () => choose(path) });
			}
			this.menuItem(doc, menu, {
				label: "Choose a folder…",
				disabled: busy,
				onSelect: () => {
					this.closeMenu(root);
					this.pickProject(view).catch(e => this.logError("pickProject", e));
				},
			});
			menu.appendChild(this.el(doc, "div", "zs-menu-note",
				"Claude can read the folder but not change it. Nothing in the folder runs, and nothing in it " +
				"changes Claude's own settings. Each project keeps its own chat."));
		});
	},

	async changeProject(view, path) {
		try {
			await this.switchProject(view, path);
			view.input.focus();
		}
		catch (e) {
			this.logError("switchProject", e);
			this.appendError(view, String((e && e.message) || e), { title: "The project could not be changed" });
		}
	},

	async pickProject(view) {
		let { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
		let picker = new FilePicker();
		picker.init(view.doc.defaultView, "Choose a project folder", picker.modeGetFolder);
		if (await picker.show() === picker.returnOK) {
			await this.changeProject(view, picker.file);
		}
	},
});
