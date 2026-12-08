// Tests for the parts of the generator that decide what a fixture means
// and what Go actually said — the two places it can be wrong in a way the
// corpus would then enforce on the engine forever.
package main

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// A real error string from Go 1.25.7, not an approximation of one: the
// whole job of goErrorCore is to survive this exact shape.
const realExecError = `template: negative-arity-upper-too-many:1:3: ` +
	`executing "negative-arity-upper-too-many" at <upper>: ` +
	`wrong number of args for upper: want 1 got 2`

func TestGoErrorCoreStripsTheWrapper(t *testing.T) {
	core, err := goErrorCore(errors.New(realExecError))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	// The core keeps its own colon-space; only the wrapper is removed.
	if want := "wrong number of args for upper: want 1 got 2"; core != want {
		t.Errorf("core = %q, want %q", core, want)
	}
}

// Go names the template executing when the error happened: a define the
// fixture invoked, or the one `execute` named, never the fixture itself.
func TestGenerateStripsARefusalInsideADefine(t *testing.T) {
	dir := fixtureWith(t,
		`{{ define "card" }}{{ template "inner" . }}{{ end }}{{ define "inner" }}{{ upper "a" "b" }}{{ end }}`,
		"expected-go-error.txt")
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"execute":"card"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := generate(dir); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got, want := readBack(t, dir, "expected-go-error.txt"), "wrong number of args for upper: want 1 got 2\n"; got != want {
		t.Errorf("recorded %q, want %q", got, want)
	}
}

func TestGoErrorCoreRefusesToGuess(t *testing.T) {
	// The node text carries a second ">: ", so the boundary is ambiguous.
	// Neither the first nor the last occurrence is right in general, and
	// the wrong pick would be written out as Go's message without complaint.
	ambiguous := `template: negative-arity-trim-too-many:1:3: ` +
		`executing "negative-arity-trim-too-many" at <trim ">: oops">: ` +
		`wrong number of args for trim: want 1 got 2`

	for _, tc := range []struct {
		name string
		text string
	}{
		{"ambiguous context end", ambiguous},
		{"no context marker at all", "template: somefixture: some other failure"},
		{"context never closed", `template: somefixture:1:3: executing "somefixture" at <upper`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			core, err := goErrorCore(errors.New(tc.text))
			if err == nil {
				t.Fatalf("expected a refusal, got core %q", core)
			}
			// The message has to carry the text that confused it, or the
			// maintainer cannot see what to fix. It is quoted into the
			// error, so that is the form to look for.
			if !strings.Contains(err.Error(), strconv.Quote(tc.text)) {
				t.Errorf("error %q does not quote the offending text", err)
			}
		})
	}
}

func writeFixture(t *testing.T, files ...string) string {
	t.Helper()
	dir := t.TempDir()
	for _, name := range files {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestDeclaredOutcome(t *testing.T) {
	for _, tc := range []struct {
		name  string
		files []string
		want  outcome
	}{
		// A render fixture is authored as a bare template.tmpl; its
		// outcome file does not exist until the generator writes one.
		{"nothing declared is a render fixture", nil, outcomeRender},
		{"expected.txt", []string{"expected.txt"}, outcomeRender},
		{"expected-go-error.txt", []string{"expected-go-error.txt"}, outcomeRefusal},
		{"expected-fragments.json", []string{"expected-fragments.json"}, outcomeJSOnly},
		{"expected-error.json", []string{"expected-error.json"}, outcomeJSOnly},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := declaredOutcome(writeFixture(t, tc.files...))
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Errorf("outcome = %v, want %v", got, tc.want)
			}
		})
	}
}

// fixtureWith builds a fixture directory holding a template and whatever
// outcome file it declares.
func fixtureWith(t *testing.T, template string, declared ...string) string {
	t.Helper()
	dir := writeFixture(t, declared...)
	if err := os.WriteFile(filepath.Join(dir, "template.tmpl"), []byte(template), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

// generate's four cases are every combination of what a fixture declared
// and what Go then did. The two disagreements have to stop the line: the
// declared-refusal arm in particular is what keeps a nil execErr away
// from goErrorCore, which would dereference it.
func TestGenerateOnDeclaredRefusal(t *testing.T) {
	t.Run("Go refuses: records the stripped message", func(t *testing.T) {
		dir := fixtureWith(t, `{{ upper "a" "b" }}`, "expected-go-error.txt")

		refused, err := generate(dir)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !refused {
			t.Error("refused = false, want true — the regen summary counts this")
		}
		got := readBack(t, dir, "expected-go-error.txt")
		if want := "wrong number of args for upper: want 1 got 2\n"; got != want {
			t.Errorf("recorded %q, want %q", got, want)
		}
	})

	t.Run("Go refuses at parse: records the stripped message", func(t *testing.T) {
		dir := fixtureWith(t, `{{ "\xZZ" }}`, "expected-go-error.txt")

		refused, err := generate(dir)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !refused {
			t.Error("refused = false, want true")
		}
		if got, want := readBack(t, dir, "expected-go-error.txt"), "invalid syntax\n"; got != want {
			t.Errorf("recorded %q, want %q", got, want)
		}
	})

	t.Run("Go renders: refuses rather than recording nothing", func(t *testing.T) {
		dir := fixtureWith(t, `{{ upper "a" }}`, "expected-go-error.txt")

		_, err := generate(dir)
		if err == nil {
			t.Fatal("expected an error when Go renders a fixture that declared a refusal")
		}
		// The rendered output belongs in the message: it is what the
		// author needs to see to know which side is wrong.
		if !strings.Contains(err.Error(), `"A"`) {
			t.Errorf("error %q does not quote what Go rendered", err)
		}
	})
}

func TestGenerateOnDeclaredRender(t *testing.T) {
	t.Run("Go renders: records the bytes", func(t *testing.T) {
		dir := fixtureWith(t, `{{ upper "a" }}`)

		refused, err := generate(dir)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if refused {
			t.Error("refused = true, want false")
		}
		if got := readBack(t, dir, "expected.txt"); got != "A" {
			t.Errorf("recorded %q, want %q", got, "A")
		}
	})

	t.Run("Go refuses: refuses, and says how to declare it", func(t *testing.T) {
		dir := fixtureWith(t, `{{ upper }}`)

		_, err := generate(dir)
		if err == nil {
			t.Fatal("expected an error when Go refuses a fixture that declared a render")
		}
		if !strings.Contains(err.Error(), "expected-go-error.txt") {
			t.Errorf("error %q does not say how to declare the refusal", err)
		}
		if _, statErr := os.Stat(filepath.Join(dir, "expected.txt")); statErr == nil {
			t.Error("a refused template left an expected.txt behind")
		}
	})

	t.Run("Go refuses at parse: refuses, and says how to declare it", func(t *testing.T) {
		dir := fixtureWith(t, `{{ "\q" }}`)

		_, err := generate(dir)
		if err == nil {
			t.Fatal("expected an error when Go cannot parse a fixture that declared a render")
		}
		if !strings.Contains(err.Error(), "expected-go-error.txt") {
			t.Errorf("error %q does not say how to declare the refusal", err)
		}
	})
}

// A parse error's wrapper names the fixture and a line, nothing else; a
// message in any other shape is not recorded as Go's.
func TestParseErrorCore(t *testing.T) {
	core, err := parseErrorCore("lit", errors.New("template: lit:3: malformed character constant: 'ab'"))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if want := "malformed character constant: 'ab'"; core != want {
		t.Errorf("core = %q, want %q", core, want)
	}
	if _, err := parseErrorCore("lit", errors.New("template: other:3: invalid syntax")); err == nil {
		t.Error("accepted a wrapper naming a different template")
	}
}

func readBack(t *testing.T, dir, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestDeclaredOutcomeRefusesTwoDeclarations(t *testing.T) {
	// The state the docs forbid and nothing used to catch: a render
	// fixture converted to a refusal fixture without retiring the old
	// reference output. Both harnesses would otherwise claim it.
	dir := writeFixture(t, "expected.txt", "expected-go-error.txt")

	_, err := declaredOutcome(dir)
	if err == nil {
		t.Fatal("expected a refusal for a fixture declaring two outcomes")
	}
	for _, name := range []string{"expected.txt", "expected-go-error.txt"} {
		if !strings.Contains(err.Error(), name) {
			t.Errorf("error %q does not name %s", err, name)
		}
	}
}
