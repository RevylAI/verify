package verify

import (
	"io"
	"os"
	"path/filepath"
	"strings"
)

const maxUploadBytes = 10 << 20

// The TypeScript and Python SDKs send the same types.
var mediaTypes = map[string]string{
	".csv":  "text/csv",
	".doc":  "application/msword",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".gif":  "image/gif",
	".html": "text/html",
	".jpeg": "image/jpeg",
	".jpg":  "image/jpeg",
	".json": "application/json",
	".mp3":  "audio/mpeg",
	".mp4":  "video/mp4",
	".pdf":  "application/pdf",
	".png":  "image/png",
	".svg":  "image/svg+xml",
	".txt":  "text/plain",
	".webp": "image/webp",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".xml":  "application/xml",
	".zip":  "application/zip",
}

type uploadFile struct {
	Name      string `json:"name"`
	MediaType string `json:"media_type"`
	Content   []byte `json:"content_base64"`
}

func readUploadFile(path string) (*uploadFile, error) {
	unreadable := func(err error) error {
		return &Error{Code: ErrInvalidArgument, Message: "UploadFile can't read " + path + ".", Cause: err}
	}
	if path == "" {
		return nil, failure(ErrInvalidArgument, "UploadFile takes the path of a local file.")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, unreadable(err)
	}
	if !info.Mode().IsRegular() {
		return nil, failure(ErrInvalidArgument, "UploadFile takes a file, and "+path+" isn't one.")
	}
	source, err := os.Open(path)
	if err != nil {
		return nil, unreadable(err)
	}
	defer func() { _ = source.Close() }()
	content, err := io.ReadAll(io.LimitReader(source, maxUploadBytes+1))
	if err != nil {
		return nil, unreadable(err)
	}
	if len(content) > maxUploadBytes {
		return nil, failure(ErrInvalidArgument, "UploadFile takes a file of at most 10 MiB, and "+path+" is larger.")
	}
	mediaType := mediaTypes[strings.ToLower(filepath.Ext(path))]
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}
	return &uploadFile{Name: filepath.Base(path), MediaType: mediaType, Content: content}, nil
}
