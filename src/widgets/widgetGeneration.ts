/**
 * Builds a widget from words: the provider chosen in Settings (Vaulto AI with
 * the cloud consent, the person's own key, or the on-device model), then the
 * validator. AI is needed only here; the saved widget never calls it again.
 */
import { generateWidgetJson } from '../services/AIService';
import { isCloudFailure } from '../services/aiFallback';
import { getEffectiveAIProvider, isLocalLLMReady } from '../services/effectiveProvider';
import { getErrorMessage } from '../utils/errorMessage';
import i18n from 'i18next';
import { getLocales } from 'expo-localization';
import { buildWidgetInstruction, buildWidgetRequest, homeCurrencyFor, keepBlocksOnChange, WIDGET_JSON_SCHEMA } from './widgetPrompt';
import { usesServerData, withoutNewServerData } from './widgetData';
import { isDataServiceMissing } from './widgetDataService';
import { fxFacingRequest, parseWidgetReply, validateWidgetSchema, type ValidationIssue, type WidgetSchema } from './widgetSchema';

export type WidgetGeneration =
    | { ok: true; schema: WidgetSchema; warnings: ValidationIssue[]; onDevice: boolean }
    | { ok: false; reason: 'invalid' | 'cloudOff' | 'signin' | 'failed'; message: string; canTryOnDevice: boolean };

const isLocal = (provider: unknown) => provider === 'local' || provider === 'local_llm';

export async function generateWidget(
    description: string,
    options: { current?: WidgetSchema; onDeviceOnly?: boolean } = {},
): Promise<WidgetGeneration> {
    const provider = options.onDeviceOnly ? 'local' : await getEffectiveAIProvider();
    const onDevice = isLocal(provider);
    const canTryOnDevice = !onDevice && (await isLocalLLMReady());
    // The app's language, not the description's: the widget is read in the app's words.
    const language = i18n.language || 'en';
    let currencyCode: string | null = null;
    try {
        currencyCode = getLocales()[0]?.currencyCode ?? null;
    } catch {
        // No locale info: fall back to the app language.
    }
    const instruction = buildWidgetInstruction(new Date(), language, homeCurrencyFor(currencyCode, language));
    const request = buildWidgetRequest(description, options.current, language);
    let lastError = '';
    // A reply that is not a usable widget is asked for once more: small models slip.
    for (let attempt = 0; attempt < 2; attempt++) {
        let raw: string;
        try {
            raw = await generateWidgetJson(instruction, request, { jsonSchema: WIDGET_JSON_SCHEMA, onDeviceOnly: onDevice });
        } catch (error) {
            // The cloud cannot answer now: the model on the phone builds it, without asking.
            if (canTryOnDevice && isCloudFailure(error)) return generateWidget(description, { ...options, onDeviceOnly: true });
            const { name, status } = (error ?? {}) as { name?: string; status?: number };
            return {
                ok: false,
                // 401: Vaulto AI needs an account (a guest without one); templates and the on-device model do not.
                reason: name === 'CloudAIDisabled' ? 'cloudOff' : status === 401 ? 'signin' : 'failed',
                message: getErrorMessage(error),
                canTryOnDevice,
            };
        }
        const result = parseWidgetReply(raw);
        if (result.ok) {
            // A change keeps the blocks the model dropped without being asked to (size fitted again).
            const changed = options.current ? validateWidgetSchema(keepBlocksOnChange(options.current, result.schema, description)) : null;
            // Rates face the way the words ask ("EUR to USD" is USD for 1 EUR), whatever the model wrote.
            const built = fxFacingRequest(changed?.ok ? changed.schema : result.schema, description, options.current);
            // Privacy switches are the person's, never the model's: kept from the widget being changed.
            const { includeProtected: _p, titlesWhenLocked: _t, ...schema } = built;
            const kept = {
                ...schema,
                ...(options.current?.privacy === 'counts' ? { privacy: 'counts' as const } : {}),
                ...(options.current?.includeProtected ? { includeProtected: true } : {}),
                ...(options.current?.titlesWhenLocked ? { titlesWhenLocked: true } : {}),
            };
            // Live data (rates, weather, news) while the server has no data service: refused
            // honestly like any source the app cannot reach, instead of a widget that never fills.
            if (usesServerData(kept) && await isDataServiceMissing(kept)) {
                const reason = i18n.t('widgets.dataServiceMissing', 'Live data (exchange rates, crypto, weather, news) is not available in Vaulto yet.');
                // Fitted again from the size the reply asked for: "made bigger" only if still needed.
                const asked = result.warnings.find(issue => issue.code === 'size_grown')?.asked;
                const stripped = withoutNewServerData(kept, options.current, reason, asked);
                if (stripped?.ok) {
                    const warnings = [...result.warnings.filter(issue => issue.code !== 'size_grown'), ...stripped.warnings];
                    return { ok: true, schema: stripped.schema, warnings, onDevice };
                }
            }
            return { ok: true, schema: kept, warnings: result.warnings, onDevice };
        }
        lastError = result.errors.map(issue => issue.code).join(', ');
    }
    return { ok: false, reason: 'invalid', message: lastError, canTryOnDevice };
}
