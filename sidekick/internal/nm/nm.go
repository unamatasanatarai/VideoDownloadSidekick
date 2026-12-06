package nm

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"sync"
)

// MaxHostToBrowserBytes is the Firefox native messaging 1 MB limit.
const MaxHostToBrowserBytes = 1024 * 1024

// MaxBrowserToHostBytes bounds incoming messages safely.
const MaxBrowserToHostBytes = 16 * 1024 * 1024

var ErrMessageTooLarge = errors.New("native message exceeds 1 MB host-to-browser limit")

// DecodeError reports a well-framed message whose JSON payload is invalid. The frame was fully
// consumed, so the stream is still aligned and the caller may keep reading.
type DecodeError struct{ Err error }

func (e DecodeError) Error() string { return "malformed message: " + e.Err.Error() }
func (e DecodeError) Unwrap() error { return e.Err }

// Codec reads and writes 4-byte native-endian length-prefixed JSON messages.
type Codec struct {
	r  io.Reader
	w  io.Writer
	mu sync.Mutex
}

func NewCodec(r io.Reader, w io.Writer) *Codec {
	return &Codec{r: r, w: w}
}

func (c *Codec) ReadMessage(dst any) error {
	var length uint32
	if err := binary.Read(c.r, binary.NativeEndian, &length); err != nil {
		return err
	}
	if length == 0 || length > MaxBrowserToHostBytes {
		return errors.New("invalid incoming message length")
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(c.r, buf); err != nil {
		return err
	}
	if err := json.Unmarshal(buf, dst); err != nil {
		return DecodeError{Err: err}
	}
	return nil
}

func (c *Codec) WriteMessage(src any) error {
	payload, err := json.Marshal(src)
	if err != nil {
		return err
	}
	if len(payload) > MaxHostToBrowserBytes {
		return ErrMessageTooLarge
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := binary.Write(c.w, binary.NativeEndian, uint32(len(payload))); err != nil {
		return err
	}
	_, err = c.w.Write(payload)
	return err
}
