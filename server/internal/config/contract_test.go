package config

import (
	"encoding/json"
	"os"
	"testing"
)

type configContract struct {
	DefaultMaxMessageBytes int64 `json:"defaultMaxMessageBytes"`
	DefaultMaxImageBytes   int64 `json:"defaultMaxImageBytes"`
	DefaultMaxImages       int64 `json:"defaultMaxImages"`
}

func TestDefaultLimitsMatchContract(t *testing.T) {
	raw, err := os.ReadFile("../../../protocol-contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var contract configContract
	if err := json.Unmarshal(raw, &contract); err != nil {
		t.Fatal(err)
	}
	if DefaultMaxMessageBytes != contract.DefaultMaxMessageBytes {
		t.Fatalf("DefaultMaxMessageBytes = %d, contract %d", DefaultMaxMessageBytes, contract.DefaultMaxMessageBytes)
	}
	encodedPerImage := ((contract.DefaultMaxImageBytes + 2) / 3) * 4
	if encodedPerImage*contract.DefaultMaxImages+4096 > contract.DefaultMaxMessageBytes {
		t.Fatalf("maximum image prompt (%d bytes) exceeds relay message limit %d",
			encodedPerImage*contract.DefaultMaxImages+4096, contract.DefaultMaxMessageBytes)
	}
}
