// atom's Rust engine on a phone, as JSI functions on `globalThis.__atom`.
#pragma once

#include <jsi/jsi.h>

namespace atom {

/**
 * Puts `__atom` on the runtime's global object. `ream android:*` calls it
 * from the app's library (atom's `reamNative.android.jsi`), before the bundle
 * runs, on the JS thread.
 */
void install(facebook::jsi::Runtime& rt);

} // namespace atom
