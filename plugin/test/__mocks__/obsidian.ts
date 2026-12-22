export const apiVersion = "1.7.2";

export function requestUrl(): never {
	throw new Error("Mock requestUrl must be provided by the test");
}

export class PluginSettingTab {
	app: unknown;
	plugin: unknown;
	containerEl: unknown;

	constructor(app: unknown, plugin: unknown) {
		this.app = app;
		this.plugin = plugin;
	}
}

export class Modal {
	app: unknown;
	constructor(app: unknown) {
		this.app = app;
	}
}

export class Notice {
	constructor(public message: string, public timeout?: number) {}
	hide(): void {}
	setMessage(message: string): void {
		this.message = message;
	}
}

export class Setting {
	constructor(public containerEl: unknown) {}
}
