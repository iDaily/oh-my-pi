/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";
import { STT_SUBMIT_TRIGGER_OPTIONS, STT_SUBMIT_TRIGGER_VALUES } from "./submit-trigger";

// Speech-to-text
export const cfgSttEnabled = register({
	id: "stt.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Speech",
		label: "Speech-to-Text",
		description: "Enable speech-to-text input via microphone",
	},
});

export const STT_LANGUAGE_VALUES = ["auto", "chinese", "english"] as const;

export type SttLanguage = (typeof STT_LANGUAGE_VALUES)[number];

/** Whisper language names. `auto` omits the language so the checkpoint detects it. */
export const STT_LANGUAGE_OPTIONS = [
	{ value: "auto", label: "Auto", description: "Detect the spoken language." },
	{ value: "chinese", label: "Chinese", description: "Mandarin. Highest accuracy for Chinese dictation." },
	{ value: "english", label: "English", description: "English dictation." },
] satisfies ReadonlyArray<{ value: SttLanguage; label: string; description: string }>;

/** Language token sent to a dictation model, or undefined when detection is left to the model. */
export function sttLanguageToken(language: string): string | undefined {
	if (language === "auto" || language === "") return undefined;
	if (language === "en" || language === "english") return "english";
	if (language === "zh" || language === "chinese") return "chinese";
	return language;
}

export const cfgSttLanguage = register({
	id: "stt.language",
	type: "enum",
	values: STT_LANGUAGE_VALUES,
	default: "chinese",
	ui: {
		tab: "interaction",
		group: "Speech",
		label: "Speech-to-Text Language",
		description:
			"Language passed to multilingual dictation models such as Whisper. Fluid Speech Pro, Parakeet and the English-only streaming model ignore it.",
		options: STT_LANGUAGE_OPTIONS,
	},
});

export const cfgSttSubmitTrigger = register({
	id: "stt.submitTrigger",
	type: "enum",
	values: STT_SUBMIT_TRIGGER_VALUES,
	default: "never",
	ui: {
		tab: "interaction",
		group: "Speech",
		label: "Speech-to-Text Submit Trigger",
		description:
			"Choose when speech dictation automatically submits: Never, Release (2+ words), Release with complete sentence, or When I Say Submit.",
		options: STT_SUBMIT_TRIGGER_OPTIONS,
	},
});
