import { AppState } from 'react-native';
import { createBreath, setBreath } from './eventLoopBreath';

// Imported once for its effect (context/EncryptionContext): long JS work takes
// its turns from timers only while the app is in front (utils/eventLoopBreath).
// Without AppState (tests) the plain timer stays.
if (typeof AppState?.addEventListener === 'function') {
    setBreath(createBreath({
        isActive: () => AppState.currentState === 'active',
        onLeave: (onLeave) => {
            const subscription = AppState.addEventListener('change', (state) => {
                if (state !== 'active') onLeave();
            });
            return () => subscription.remove();
        },
        schedule: (run) => {
            setTimeout(run, 0);
        },
    }));
}
