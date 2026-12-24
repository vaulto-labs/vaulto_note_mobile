// Metro, as Expo sets it up, plus inline requires: an imported module is
// loaded where it is first used, not when the importing file loads. At launch
// only what the first screen needs runs before the notes appear; the other
// screens (getComponent in AppNavigator) load when opened.
//
// Modules whose import does something by itself (registers a listener, a
// handler or a polyfill) must be imported bare (`import './x'`), which stays
// eager unless the same file also imports names from that module (the two are
// folded into one inlined require): see src/launchSetup.ts.
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

config.transformer.getTransformOptions = async () => ({
    transform: {
        experimentalImportSupport: true,
        inlineRequires: true,
    },
});

module.exports = config;
