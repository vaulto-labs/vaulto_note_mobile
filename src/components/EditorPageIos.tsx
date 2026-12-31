import React from 'react';
import { Platform } from 'react-native';
import { WebView, type WebViewMessageEvent, type WebViewProps } from 'react-native-webview';
import { type EditorBridge } from '@10play/tentap-editor';

/**
 * The editor's page on iOS, instead of tentap's RichText.
 *
 * RichText mounts its WebView a second time after the first load (a workaround
 * for react-native-webview 13.12.3 #3578, fixed there in 13.12.5): every note
 * was started twice, and what was sent to the page in between (the text typed
 * early into a new note, the focus that raises the keyboard) went to the page
 * being thrown away. This one is mounted once. What the page gets is the same;
 * the padding for the keyboard is the editor's own (`contentBottomPadding`).
 */
export const EditorPageIos = ({ editor, ...props }: WebViewProps & { editor: EditorBridge }) => {
    const handleMessage = (event: WebViewMessageEvent) => {
        const { data } = event.nativeEvent;
        if (typeof data !== 'string') return;
        const message = JSON.parse(data);
        editor.bridgeExtensions?.forEach((extension) => extension.onEditorMessage?.(message, editor));
    };
    return (
        <WebView
            scrollEnabled={false}
            source={{ html: editor.customSource || '', baseUrl: editor.webviewBaseURL }}
            injectedJavaScript={extensionStylesJs(editor)}
            injectedJavaScriptBeforeContentLoaded={pageStartJs(editor)}
            hideKeyboardAccessoryView
            onMessage={handleMessage}
            ref={editor.webviewRef as React.RefObject<WebView | null>}
            webviewDebuggingEnabled={__DEV__}
            keyboardDisplayRequiresUserAction={false}
            {...props}
        />
    );
};

/** What the page reads as it starts (tentap's getInjectedJSBeforeContentLoad). */
const pageStartJs = (editor: EditorBridge): string => {
    const extensions = editor.bridgeExtensions ?? [];
    const configs = Object.fromEntries(extensions.map((extension) => [
        extension.name, { optionsConfig: extension.config, extendConfig: extension.extendConfig },
    ]));
    return [
        // JSON.stringify twice: a string literal for the page, whatever is in the configs.
        `window.bridgeExtensionConfigMap = ${JSON.stringify(JSON.stringify(configs))};`,
        `window.whiteListBridgeExtensions = ${JSON.stringify(extensions.map((extension) => extension.name))};`,
        editor.initialContent ? `window.initialContent = ${JSON.stringify(editor.initialContent)};` : '',
        `window.editable = ${editor.editable};`,
        `window.disableColorHighlight = ${!!editor.disableColorHighlight};`,
        `window.dynamicHeight = ${editor.dynamicHeight};`,
        'window.contentInjected = true;',
        `window.platform = ${JSON.stringify(Platform.OS)};`,
    ].join(' ');
};

/** Each extension's styles, under its name (tentap's getInjectedJS). */
const extensionStylesJs = (editor: EditorBridge): string => {
    const styles = Object.fromEntries((editor.bridgeExtensions ?? []).map((extension) => [extension.name, extension.extendCSS || '']));
    return `(() => {
        const styles = ${JSON.stringify(styles)};
        Object.keys(styles).forEach((name) => {
            let element = document.head.querySelector('style[data-tag="' + name + '"]');
            if (!element) {
                element = document.createElement('style');
                element.setAttribute('data-tag', name);
                document.head.appendChild(element);
            }
            // The page's source has them already: written again, the whole note is laid out anew.
            if (element.textContent !== styles[name]) element.textContent = styles[name];
        });
    })(); true;`;
};
