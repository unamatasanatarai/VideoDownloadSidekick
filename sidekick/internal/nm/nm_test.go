package nm

import (
	"bytes"
	"strings"
	"testing"
)

func TestCodecRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	c := NewCodec(&buf, &buf)

	in := map[string]any{"id": "1", "cmd": "info"}
	if err := c.WriteMessage(in); err != nil {
		t.Fatalf("WriteMessage failed: %v", err)
	}

	var out map[string]any
	if err := c.ReadMessage(&out); err != nil {
		t.Fatalf("ReadMessage failed: %v", err)
	}
	if out["cmd"] != "info" {
		t.Fatalf("expected cmd=info, got %v", out["cmd"])
	}
}

func TestCodecRejectsOver1MB(t *testing.T) {
	var buf bytes.Buffer
	c := NewCodec(&buf, &buf)

	oversized := map[string]string{
		"blob": strings.Repeat("a", MaxHostToBrowserBytes+10),
	}
	if err := c.WriteMessage(oversized); err != ErrMessageTooLarge {
		t.Fatalf("expected ErrMessageTooLarge, got %v", err)
	}
}
