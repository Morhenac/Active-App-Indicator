/**
 * Active App Indicator — extension.js
 *
 * Shows the focused application's icon and name on the LEFT side of the
 * GNOME top bar, with a dropdown menu providing "App Details" and "Quit".
 *
 * Compatible with GNOME Shell 45+ (ESModules required).
 *
 * Architecture:
 *  - AppMenuIndicator   : PanelMenu.Button subclass that owns the UI
 *  - AppMenuExtension   : Extension lifecycle (enable / disable)
 *
 * Signal strategy:
 *  - Shell.WindowTracker::notify::focus-app  → fires when the focused *app*
 *    changes (handles app-to-app switches and window-to-desktop transitions).
 *  - global.display::notify::focus-window   → fires on every window-level
 *    focus change (catches same-app window switches and initial state).
 *
 * Both signals call the same _sync() method, which is idempotent and safe
 * to call redundantly.
 */

import GObject from 'gi://GObject';
import Gio     from 'gi://Gio';
import Pango   from 'gi://Pango';
import Shell   from 'gi://Shell';
import St      from 'gi://St';
import Clutter from 'gi://Clutter';

import { Extension }    from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main        from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu   from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu   from 'resource:///org/gnome/shell/ui/popupMenu.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Human-readable name used in the panel button's accessible label. */
const INDICATOR_NAME = 'Active App Indicator';

/** Symbolic icon shown when no app is focused (e.g. the desktop is active). */
const PLACEHOLDER_ICON = 'user-desktop-symbolic';

/** Fallback icon when an app has no associated icon. */
const FALLBACK_ICON = 'application-x-executable-symbolic';

/** Text shown in the indicator when the desktop itself is focused. */
const PLACEHOLDER_LABEL = 'Desktop';

/** Icon pixel size in the panel button. */
const ICON_SIZE = 16;

// ─── AppMenuIndicator ─────────────────────────────────────────────────────────

/**
 * The panel button that appears on the LEFT side of the top bar.
 *
 * It contains a horizontal box with:
 *   [app icon]  [app name label]
 *
 * Clicking it opens a PopupMenu with:
 *   • App Details  (opens the app in GNOME Software via appstream:// URI)
 *   • ─────────────────
 *   • Quit         (politely closes all windows of the focused app)
 */
const AppMenuIndicator = GObject.registerClass(
class AppMenuIndicator extends PanelMenu.Button {

    /**
     * @param {Shell.WindowTracker} windowTracker  – singleton WindowTracker
     */
    _init(windowTracker) {
        // menuAlignment=0.0 → drop-down aligns to the left edge of the button,
        // which is idiomatic for left-panel indicators.
        super._init(0.0, INDICATOR_NAME, false);

        this._windowTracker = windowTracker;
        this._currentApp    = null;  // currently tracked Shell.App

        // ── Build the button's visual content ──────────────────────────────

        // Outer container — horizontal row inside the panel button
        this._box = new St.BoxLayout({
            style_class: 'app-menu-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._box);

        // Application icon (GIcon-based so we can swap it at runtime)
        this._icon = new St.Icon({
            icon_name: PLACEHOLDER_ICON,
            icon_size: ICON_SIZE,
            style_class: 'app-menu-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._box.add_child(this._icon);

        // Application name label
        this._label = new St.Label({
            text: PLACEHOLDER_LABEL,
            style_class: 'app-menu-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        // Clip long app names with an ellipsis (…) rather than overflowing.
        // Using the Pango enum directly is self-documenting and type-safe.
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._box.add_child(this._label);

        // ── Build the drop-down menu ────────────────────────────────────────

        // "App Details" — launches the application's detail page in GNOME
        // Software (or the system's default appstream:// handler).
        this._detailsItem = new PopupMenu.PopupMenuItem('App Details');
        this._detailsItem.connect('activate', () => this._onAppDetails());
        this.menu.addMenuItem(this._detailsItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // "Quit" — requests the focused app to close all its windows politely
        this._quitItem = new PopupMenu.PopupMenuItem('Quit');
        this._quitItem.add_style_class_name('app-menu-quit-item');
        this._quitItem.connect('activate', () => this._onQuit());
        this.menu.addMenuItem(this._quitItem);

        // ── Connect focus-tracking signals ─────────────────────────────────

        // notify::focus-app fires when the focused application object changes
        // (including when focus moves to the desktop → focus_app === null).
        this._focusAppId = this._windowTracker.connect(
            'notify::focus-app',
            () => this._sync()
        );

        // notify::focus-window fires on every Mutter-level window focus event.
        // This catches edge cases where two windows belong to the same app but
        // focus-app doesn't re-fire (e.g., alt-tab within the same app).
        this._focusWinId = global.display.connect(
            'notify::focus-window',
            () => this._sync()
        );

        // Perform an initial sync so the indicator shows the correct app at
        // extension-enable time (e.g., after a Shell restart).
        this._sync();
    }

    // ── Private helpers ──────────────────────────────────────────────────────

    /**
     * Reads the current focused app from WindowTracker and updates the UI.
     *
     * Note: we do NOT short-circuit on `focusedApp === this._currentApp`
     * unconditionally, because the same app may still need an icon/label
     * refresh after a window switch within the same application.
     *
     * Guard: if _windowTracker has already been nulled by destroy() (possible
     * in a signal-fires-after-destroy race on rapid enable/disable cycles),
     * we return immediately to avoid a TypeError.
     */
    _sync() {
        if (!this._windowTracker)
            return;

        const focusedApp = this._windowTracker.focus_app;
        this._currentApp = focusedApp;

        if (focusedApp)
            this._updateForApp(focusedApp);
        else
            this._updateForDesktop();
    }

    /**
     * Sets the icon on the St.Icon safely, without triggering GLib warnings.
     *
     * St.Icon gives priority to `gicon` when both `gicon` and `icon_name` are
     * set.  To avoid stale state we always clear the one we're not using by
     * setting it to `null` / empty-string respectively — but we use the public
     * `set_icon_name` / `set_gicon` accessors to avoid direct property writes
     * that can conflict on some GObject versions.
     *
     * @param {Gio.Icon|null} gicon      – GIcon to use (or null)
     * @param {string}        iconName   – icon-name fallback (used when gicon is null)
     */
    _setIcon(gicon, iconName) {
        if (gicon) {
            // Unset icon_name first so Clutter doesn't try to load both
            this._icon.icon_name = '';
            this._icon.gicon     = gicon;
        } else {
            this._icon.gicon     = null;
            this._icon.icon_name = iconName;
        }
    }

    /**
     * Updates the indicator for a focused application.
     *
     * @param {Shell.App} app – the currently focused ShellApp
     */
    _updateForApp(app) {
        // ── Icon ──────────────────────────────────────────────────────────
        // app.get_app_info() returns a Gio.DesktopAppInfo (or null for apps
        // without a .desktop file, e.g. some Wine or legacy X11 apps).
        const appInfo = app.get_app_info();

        // get_icon() returns a GIcon (Gio.ThemedIcon, Gio.FileIcon, etc.) or null.
        // Flatpak apps always have a GIcon because their .desktop is sandboxed-complete.
        const gicon = appInfo ? appInfo.get_icon() : null;

        this._setIcon(gicon, FALLBACK_ICON);

        // ── Label ─────────────────────────────────────────────────────────
        // app.get_name() returns the localised application name from the
        // .desktop file, or a best-guess from the WM_CLASS if there's no
        // .desktop file (common with Electron and Wine apps).
        this._label.set_text(app.get_name() || PLACEHOLDER_LABEL);

        // ── Menu item sensitivity ─────────────────────────────────────────
        // Both actions are valid when an app is focused.
        this._detailsItem.sensitive = (appInfo !== null);
        this._quitItem.sensitive    = true;
    }

    /**
     * Resets the indicator to the "desktop focused" / no-app state.
     */
    _updateForDesktop() {
        this._setIcon(null, PLACEHOLDER_ICON);
        this._label.set_text(PLACEHOLDER_LABEL);

        // Neither action makes sense without a focused app.
        this._detailsItem.sensitive = false;
        this._quitItem.sensitive    = false;
    }

    /**
     * "App Details" handler.
     *
     * Opens the application's detail page via the system's appstream://
     * URI handler.  On a typical GNOME desktop this opens GNOME Software.
     * If the app has no desktop ID (e.g. some terminal apps), we fall back
     * silently — the menu item is already marked insensitive in that case.
     *
     * We intentionally do NOT call appInfo.launch() because that would
     * start a second instance of the app, which is not "App Details".
     */
    _onAppDetails() {
        if (!this._currentApp)
            return;

        this.menu.close();

        const appInfo = this._currentApp.get_app_info();
        if (!appInfo)
            return;

        try {
            // Build an appstream:// URI from the app's desktop ID.
            // Example: "org.gnome.Calculator.desktop" → "appstream://org.gnome.Calculator"
            const desktopId = appInfo.get_id() ?? '';
            const appId     = desktopId.replace(/\.desktop$/i, '');

            // Guard: if get_id() returned null or an empty string the URI
            // would be "appstream://" with no target — bail out silently.
            // The menu item is already insensitive for no-desktop-file apps,
            // so this path should not normally be reached.
            if (!appId)
                return;

            const appstreamUri = `appstream://${appId}`;

            // Gio.AppInfo.launch_default_for_uri() delegates to the OS's
            // registered xdg-open handler for the scheme — GNOME Software
            // registers itself for appstream://.
            Gio.AppInfo.launch_default_for_uri(appstreamUri, null);
        } catch (e) {
            // Non-fatal: appstream:// may not be handled on all systems
            // (e.g., distros without GNOME Software). Warn rather than error.
            console.warn(`ActiveAppIndicator: could not open App Details — ${e.message}`);
        }
    }

    /**
     * "Quit" handler.
     *
     * Calls Shell.App.request_quit(), which sends WM_DELETE_WINDOW to all
     * windows of the focused app, giving it a chance to save data.
     * This is the same mechanism GNOME's own "Force Quit" extension uses.
     */
    _onQuit() {
        if (!this._currentApp)
            return;

        this.menu.close();

        try {
            // request_quit() sends WM_DELETE_WINDOW to every window owned by
            // the app; the app can still veto the close (e.g., "unsaved changes").
            // This is a polite request — it does NOT force-kill the process.
            this._currentApp.request_quit();
        } catch (e) {
            // Non-fatal: warn so we don't spam the journal on transient failures.
            console.warn(`ActiveAppIndicator: could not quit app — ${e.message}`);
        }
    }

    // ── Lifecycle ────────────────────────────────────────────────────────────

    /**
     * Disconnect all signals and clean up resources.
     * Called automatically by PanelMenu.Button.destroy() via the GObject
     * destruction chain when the extension is disabled.
     */
    destroy() {
        // Disconnect WindowTracker signal to prevent stale callbacks after disable
        if (this._focusAppId) {
            this._windowTracker.disconnect(this._focusAppId);
            this._focusAppId = null;
        }

        // Disconnect global.display signal
        if (this._focusWinId) {
            global.display.disconnect(this._focusWinId);
            this._focusWinId = null;
        }

        // Release object references to allow GC
        this._currentApp    = null;
        this._windowTracker = null;

        super.destroy();
    }
});

// ─── Extension class ──────────────────────────────────────────────────────────

/**
 * Main extension lifecycle class.
 *
 * GNOME Shell 45+ requires extensions to export a default class that extends
 * Extension and implements enable() / disable().
 *
 * Rules followed:
 *  - All state is created in enable() and torn down in disable().
 *  - No state is stored at module scope (avoids ghost-state after Shell restart).
 *  - Shell.WindowTracker.get_default() is a cheap singleton call, safe in enable().
 */
export default class AppMenuExtension extends Extension {

    enable() {
        // Shell.WindowTracker is a GLib singleton — get_default() is cheap.
        const windowTracker = Shell.WindowTracker.get_default();

        this._indicator = new AppMenuIndicator(windowTracker);

        // addToStatusArea(role, indicator, position, box)
        //   role     – unique string key used internally by the panel to track
        //              this indicator; using this.uuid avoids collisions.
        //   position – 0-based slot index within the target box.
        //              1 = just after the "Activities" button (slot 0).
        //   box      – 'left' | 'center' | 'right'  (public string API).
        //              Do NOT pass Main.panel._leftBox directly — that accesses
        //              a private property and breaks on internal panel changes.
        Main.panel.addToStatusArea(
            this.uuid,   // unique role string derived from extension UUID
            this._indicator,
            1,           // position: slot 1, just after the Activities button
            'left'       // target box: LEFT side of the top bar
        );
    }

    disable() {
        // AppMenuIndicator.destroy() disconnects all signals before calling
        // PanelMenu.Button.destroy(), which removes it from the panel itself.
        this._indicator?.destroy();
        this._indicator = null;
    }
}
