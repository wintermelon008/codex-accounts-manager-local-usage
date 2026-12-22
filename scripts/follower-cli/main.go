// Windows entry point for the host-local VS Code launcher.
package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func main() {
	exe, err := os.Executable()
	if err != nil {
		panic(err)
	}
	home := filepath.Dir(exe)
	var cli string
	if strings.EqualFold(filepath.Base(exe), "codex.exe") {
		root := readPath(exe + ".manager-root")
		home = readPath(filepath.Join(root, "ide-cli"))
		if !strings.EqualFold(home, filepath.Join(root, "ide-home")) {
			id := filepath.Base(home)
			if len(id) != 64 || strings.Trim(id, "0123456789abcdef") != "" ||
				!strings.EqualFold(home, filepath.Join(root, "follower-homes", id)) {
				panic("Invalid Codex profile")
			}
		}
		cli = exe + ".codex-accounts-manager-original.exe"
	} else {
		cli = readPath(filepath.Join(home, "cli-path"))
	}
	profile := home
	follower := !strings.EqualFold(filepath.Base(home), "ide-home")
	if follower {
		if _, err = os.Stat(filepath.Join(profile, "use-ide-home")); err == nil {
			home = filepath.Join(filepath.Dir(filepath.Dir(profile)), "ide-home")
		} else if !os.IsNotExist(err) {
			panic("Invalid Codex profile marker")
		}
		if _, err = os.Stat(filepath.Join(home, "auth.json")); err != nil {
			panic("Inactive Codex profile")
		}

		os.Unsetenv("OPENAI_API_KEY")
		os.Unsetenv("CODEX_API_KEY")
	}
	for _, pair := range os.Environ() {
		key, _, _ := strings.Cut(pair, "=")
		if strings.HasPrefix(strings.ToUpper(key), "CODEX_ACCOUNTS_") || strings.EqualFold(key, "AIDECK_DATA_DIR") {
			os.Unsetenv(key)
		}
	}
	if err = os.Setenv("CODEX_HOME", home); err != nil {
		panic(err)
	}
	args := os.Args[1:]
	for _, arg := range args {
		if arg == "app-server" {
			policy, err := os.ReadFile(filepath.Join(profile, "child-policy"))
			if err != nil {
				panic("Missing child environment policy")
			}
			args = append(args, "-c", string(policy))
			if follower {
				args = append(args, "-c", `cli_auth_credentials_store="file"`)
			}
			break
		}
	}
	command := exec.Command(cli, args...)
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	command.Stdin, command.Stdout, command.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err = command.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			os.Exit(exit.ExitCode())
		}
		panic(err)
	}
}

func readPath(name string) string {
	raw, err := os.ReadFile(name)
	if err != nil || !filepath.IsAbs(string(raw)) {
		panic("Missing Codex path")
	}
	return filepath.Clean(string(raw))
}
