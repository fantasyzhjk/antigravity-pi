#!/usr/bin/env nu

# Install, update, or uninstall the antigravity-pi plugin (Nushell)

def resolve-home []: nothing -> string {
    let candidates = [
        ($env | get -o USERPROFILE | default "")
        ($env | get -o HOME | default "")
    ] | where { |v| $v | is-not-empty }

    if ($candidates | is-not-empty) { $candidates | first } else { $nu.home-dir }
}

def main [
    --uninstall (-u)  # Uninstall antigravity-pi from ~/.gemini/config/plugins
    --status (-s)     # Check installation status and settings path
] {
    let plugin_name = "antigravity-pi"
    let source_dir = $env.FILE_PWD
    let home = (resolve-home)
    let plugins_root = ($home | path join ".gemini" "config" "plugins")
    let target_dir = ($plugins_root | path join $plugin_name)
    let settings_file = ($home | path join ".gemini" "config" "antigravity-pi-settings.json")

    if $status {
        let installed = ($target_dir | path exists)
        let has_settings = ($settings_file | path exists)
        print $"(ansi cyan)antigravity-pi status(ansi reset)"
        print $"  plugin:   (if $installed { $'(ansi green)installed(ansi reset)' } else { $'(ansi yellow)not installed(ansi reset)' }) -> ($target_dir)"
        print $"  settings: (if $has_settings { $'(ansi green)present(ansi reset)' } else { $'(ansi dark_gray)defaults(ansi reset)' }) -> ($settings_file)"
        return
    }

    if $uninstall {
        if ($target_dir | path exists) {
            rm -rf $target_dir
            print $"(ansi green)Uninstalled ($plugin_name) from ($target_dir)(ansi reset)"
        } else {
            print $"(ansi yellow)($plugin_name) is not installed at ($target_dir)(ansi reset)"
        }
        return
    }

    if (which node | is-empty) {
        print -e $"(ansi red)Node.js >= 20 is required.(ansi reset)"
        exit 1
    }

    mkdir $plugins_root
    let items = ["plugin.json" "package.json" "README.md" "rules" "src" "skills" "sidecars"]

    if ($target_dir | path exists) {
        try {
            # Remove legacy MCP files if upgrading from 0.1.x
            for legacy in ["mcp_config.json" ("src" | path join "mcp-server.mjs")] {
                let p = ($target_dir | path join $legacy)
                if ($p | path exists) {
                    try { rm -f $p } catch {}
                }
            }
            for item in $items {
                let src = ($source_dir | path join $item)
                if ($src | path exists) {
                    cp -rf $src $target_dir
                }
            }
            print $"(ansi green)Updated ($plugin_name) in ($target_dir)(ansi reset)"
            print $"(ansi cyan)Reload plugins or restart Antigravity to apply changes.(ansi reset)"
        } catch { |err|
            print -e $"(ansi red)Update failed: ($err.msg)(ansi reset)"
            exit 1
        }
        return
    }

    let stamp = (date now | format date "%Y%m%d%H%M%S")
    let stage_dir = ($plugins_root | path join $".($plugin_name).staging.($stamp)")

    try {
        mkdir $stage_dir
        for item in $items {
            let src = ($source_dir | path join $item)
            if ($src | path exists) {
                cp -r $src ($stage_dir | path join $item)
            }
        }
        mv $stage_dir $target_dir
        print $"(ansi green)Installed ($plugin_name) to ($target_dir)(ansi reset)"
        print $"(ansi cyan)Restart Antigravity \(or reload plugins\) to activate /pi & Pi Console.(ansi reset)"
    } catch { |err|
        if ($stage_dir | path exists) { rm -rf $stage_dir }
        print -e $"(ansi red)Install failed: ($err.msg)(ansi reset)"
        exit 1
    }
}
