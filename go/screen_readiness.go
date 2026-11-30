package verify

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image/color"
	"image/png"
	"time"
)

// waitAppReady returns once the app's first screen has drawn, for app sessions inside a computer: on Mac hosts that
// report app_ready on health, when it is true; on older hosts, once the screen has content and holds still across two
// reads.
func (s *Session) waitAppReady(ctx context.Context) error {
	waitCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	for {
		r, err := s.client.send(waitCtx, "GET", s.workerPath("health"), nil, true, 10*time.Second, true)
		if ctx.Err() != nil {
			return contextError(ctx)
		}
		var health struct {
			AppReady *bool `json:"app_ready"`
		}
		if err != nil || r.status != 200 || decode(r, &health) != nil || health.AppReady == nil {
			return s.waitFirstScreen(waitCtx, ctx, true)
		}
		if *health.AppReady {
			return nil
		}
		if err := pause(waitCtx, 500*time.Millisecond); err != nil {
			if ctx.Err() != nil {
				return contextError(ctx)
			}
			if s.log != nil {
				s.log("debug: app_ready was still false when the first-screen wait ended; continuing.")
			}
			return nil
		}
	}
}

func (s *Session) waitFirstScreen(startupCtx, callerCtx context.Context, settled bool) error {
	limit := 10 * time.Second
	if settled {
		limit = 30 * time.Second
	}
	waitCtx, cancel := context.WithTimeout(startupCtx, limit)
	defer cancel()
	previous := ""
	for {
		r, err := s.client.send(waitCtx, "GET", s.workerPath("screenshot"), nil, false, 10*time.Second, true)
		if callerCtx.Err() != nil {
			return contextError(callerCtx)
		}
		if waitCtx.Err() != nil {
			break
		}
		if err != nil {
			if s.log != nil {
				s.log("debug: Best-effort first-screen wait skipped: screenshot request failed.")
			}
			return nil
		}
		if r.status == 200 {
			fingerprint, err := screenFingerprint(r.body)
			if callerCtx.Err() != nil {
				return contextError(callerCtx)
			}
			if waitCtx.Err() != nil {
				break
			}
			if err != nil {
				if s.log != nil {
					s.log("debug: Best-effort first-screen wait skipped: screenshot PNG could not be inspected.")
				}
				return nil
			}
			if fingerprint != "" && (!settled || fingerprint == previous) {
				return nil
			}
			previous = fingerprint
		} else if r.status != 409 && r.status != 503 {
			if s.log != nil {
				s.log("debug: Best-effort first-screen wait skipped: screenshot is unavailable.")
			}
			return nil
		}
		if err := pause(waitCtx, 500*time.Millisecond); err != nil {
			break
		}
	}
	if callerCtx.Err() != nil {
		return contextError(callerCtx)
	}
	if s.log != nil {
		if settled {
			s.log("debug: Best-effort first-screen wait timed out; continuing without a settled screenshot.")
		} else {
			s.log("debug: Best-effort first-screen wait timed out; continuing without a non-blank screenshot.")
		}
	}
	return nil
}

func nonBlankPNG(data []byte) (bool, error) {
	fingerprint, err := screenFingerprint(data)
	return fingerprint != "", err
}

// screenFingerprint digests the screenshot's interior (the middle 80% each way, so the status bar and home indicator
// don't count), or returns "" when that interior is one flat colour.
func screenFingerprint(data []byte) (string, error) {
	if len(data) > 16*1024*1024 {
		return "", fmt.Errorf("screenshot exceeds PNG byte limit")
	}
	config, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return "", err
	}
	if config.Width <= 0 || config.Height <= 0 || int64(config.Width)*int64(config.Height) > 16_000_000 {
		return "", fmt.Errorf("screenshot exceeds PNG pixel limit")
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return "", err
	}
	left, top := config.Width/10, config.Height/10
	right, bottom := config.Width-left, config.Height-top
	first := pngRGB(img.At(left, top))
	flat := true
	digest := sha256.New()
	for y := top; y < bottom; y++ {
		for x := left; x < right; x++ {
			pixel := pngRGB(img.At(x, y))
			flat = flat && pixel == first
			digest.Write([]byte{byte(pixel[0] >> 8), byte(pixel[1] >> 8), byte(pixel[2] >> 8)})
		}
	}
	if flat {
		return "", nil
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

func pngRGB(c color.Color) [3]uint16 {
	switch pixel := c.(type) {
	case color.NRGBA:
		return [3]uint16{uint16(pixel.R) * 257, uint16(pixel.G) * 257, uint16(pixel.B) * 257}
	case color.NRGBA64:
		return [3]uint16{pixel.R, pixel.G, pixel.B}
	default:
		rgb := color.NRGBA64Model.Convert(c).(color.NRGBA64)
		return [3]uint16{rgb.R, rgb.G, rgb.B}
	}
}
