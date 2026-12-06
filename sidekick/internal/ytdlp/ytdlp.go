package ytdlp

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"os/exec"
	"strings"
	"time"
)

const extractTimeout = 90 * time.Second

var ErrInvalidURL = errors.New("yt-dlp URL must be http or https")

type NormalizedVariant struct {
	ID         string            `json:"id"`
	Extension  string            `json:"extension"`
	Width      int               `json:"width,omitempty"`
	Height     int               `json:"height,omitempty"`
	FPS        float64           `json:"fps,omitempty"`
	Bitrate    float64           `json:"bitrate,omitempty"`
	Size       int64             `json:"size,omitempty"`
	VideoCodec string            `json:"videoCodec,omitempty"`
	AudioCodec string            `json:"audioCodec,omitempty"`
	HasVideo   bool              `json:"hasVideo"`
	HasAudio   bool              `json:"hasAudio"`
	Protocol   string            `json:"protocol,omitempty"`
	FormatNote string            `json:"formatNote,omitempty"`
	URL        string            `json:"url"`
	Headers    map[string]string `json:"headers,omitempty"`
}

type NormalizedMediaGroup struct {
	Title        string              `json:"title"`
	PageURL      string              `json:"pageUrl"`
	ThumbnailURL string              `json:"thumbnailUrl,omitempty"`
	Duration     float64             `json:"duration,omitempty"`
	Variants     []NormalizedVariant `json:"variants"`
}

type rawYtdlpOutput struct {
	Title      string  `json:"title"`
	WebpageURL string  `json:"webpage_url"`
	Thumbnail  string  `json:"thumbnail"`
	Duration   float64 `json:"duration"`
	Formats    []struct {
		FormatID       string            `json:"format_id"`
		Ext            string            `json:"ext"`
		Width          int               `json:"width"`
		Height         int               `json:"height"`
		FPS            float64           `json:"fps"`
		TBR            float64           `json:"tbr"`
		Filesize       int64             `json:"filesize"`
		FilesizeApprox int64             `json:"filesize_approx"`
		VCodec         string            `json:"vcodec"`
		ACodec         string            `json:"acodec"`
		Protocol       string            `json:"protocol"`
		FormatNote     string            `json:"format_note"`
		URL            string            `json:"url"`
		HTTPHeaders    map[string]string `json:"http_headers"`
	} `json:"formats"`
}

// replayHeaders keeps only headers the addon is allowed to replay (never cookies).
func replayHeaders(h map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range h {
		switch strings.ToLower(k) {
		case "referer", "origin", "user-agent":
			if !strings.ContainsAny(v, "\r\n") {
				out[k] = v
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// Extract runs the yt-dlp binary at bin against targetURL. deno, if set, is the JavaScript
// runtime yt-dlp uses to solve YouTube's signature challenges.
func Extract(parent context.Context, bin, deno, targetURL string) (*NormalizedMediaGroup, error) {
	u, err := url.Parse(targetURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, ErrInvalidURL
	}
	ctx, cancel := context.WithTimeout(parent, extractTimeout)
	defer cancel()
	args := []string{"--dump-single-json", "--no-warnings", "--no-playlist"}
	if deno != "" {
		args = append(args, "--js-runtimes", "deno:"+deno)
	}
	// "--" ends option parsing so a URL can never be read as a yt-dlp flag.
	args = append(args, "--", targetURL)
	cmd := exec.CommandContext(ctx, bin, args...)
	out, err := cmd.Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && len(exitErr.Stderr) > 0 {
			msg := strings.TrimSpace(string(exitErr.Stderr))
			if len(msg) > 300 {
				msg = msg[len(msg)-300:]
			}
			return nil, errors.New(msg)
		}
		if errors.Is(err, exec.ErrNotFound) {
			return nil, errors.New("yt-dlp is not installed")
		}
		return nil, err
	}
	var raw rawYtdlpOutput
	if err := json.Unmarshal(out, &raw); err != nil {
		return nil, err
	}
	group := &NormalizedMediaGroup{
		Title:        raw.Title,
		PageURL:      raw.WebpageURL,
		ThumbnailURL: raw.Thumbnail,
		Duration:     raw.Duration,
	}
	for _, f := range raw.Formats {
		if f.URL == "" || f.Ext == "mhtml" || strings.HasPrefix(f.Protocol, "http_dash_segments") {
			continue
		}
		hasVideo := f.VCodec != "" && f.VCodec != "none"
		hasAudio := f.ACodec != "" && f.ACodec != "none"
		if !hasVideo && !hasAudio {
			continue
		}
		size := f.Filesize
		if size == 0 {
			size = f.FilesizeApprox
		}
		if size == 0 && f.TBR > 0 && raw.Duration > 0 {
			size = int64((f.TBR * 1000.0 / 8.0) * raw.Duration)
		}
		vcodec := f.VCodec
		if vcodec == "none" {
			vcodec = ""
		}
		acodec := f.ACodec
		if acodec == "none" {
			acodec = ""
		}
		group.Variants = append(group.Variants, NormalizedVariant{
			ID:         f.FormatID,
			Extension:  f.Ext,
			Width:      f.Width,
			Height:     f.Height,
			FPS:        f.FPS,
			Bitrate:    f.TBR * 1000,
			Size:       size,
			VideoCodec: vcodec,
			AudioCodec: acodec,
			HasVideo:   hasVideo,
			HasAudio:   hasAudio,
			Protocol:   f.Protocol,
			FormatNote: f.FormatNote,
			URL:        f.URL,
			Headers:    replayHeaders(f.HTTPHeaders),
		})
	}
	return group, nil
}
