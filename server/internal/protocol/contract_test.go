package protocol

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

type protocolContract struct {
	ProtocolVersion        int      `json:"protocolVersion"`
	ReplaceReasons         []string `json:"replaceReasons"`
	ClientCommandTypes     []string `json:"clientCommandTypes"`
	MaxSessionIDLen        int      `json:"maxSessionIdLen"`
	MaxClientIDLen         int      `json:"maxClientIdLen"`
	MaxRequestIDLen        int      `json:"maxRequestIdLen"`
	MaxSpawnCwdBytes       int      `json:"maxSpawnCwdBytes"`
	MaxSessionNameLen      int      `json:"maxSessionNameLen"`
	MaxHostLen             int      `json:"maxHostLen"`
	MaxCwdLen              int      `json:"maxCwdLen"`
	MaxBranchLen           int      `json:"maxBranchLen"`
	MaxModelLen            int      `json:"maxModelLen"`
	MaxModelRefLen         int      `json:"maxModelRefLen"`
	MaxThinkingLevelLen    int      `json:"maxThinkingLevelLen"`
	MaxExtensionVersionLen int      `json:"maxExtensionVersionLen"`
	MaxStateLen            int      `json:"maxStateLen"`
	MaxRunningToolLen      int      `json:"maxRunningToolLen"`
}

func TestProtocolContractFixture(t *testing.T) {
	raw, err := os.ReadFile("../../../protocol-contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var contract protocolContract
	if err := json.Unmarshal(raw, &contract); err != nil {
		t.Fatal(err)
	}
	if ProtocolVersion != contract.ProtocolVersion {
		t.Errorf("ProtocolVersion = %d, contract %d", ProtocolVersion, contract.ProtocolVersion)
	}
	if !reflect.DeepEqual(ReplaceReasons, contract.ReplaceReasons) {
		t.Errorf("ReplaceReasons = %v, contract %v", ReplaceReasons, contract.ReplaceReasons)
	}
	if !reflect.DeepEqual(ClientCommandTypes, contract.ClientCommandTypes) {
		t.Errorf("ClientCommandTypes = %v, contract %v", ClientCommandTypes, contract.ClientCommandTypes)
	}
	checks := []struct {
		name      string
		got, want int
	}{
		{"maxSessionIdLen", MaxSessionIDLen, contract.MaxSessionIDLen},
		{"maxClientIdLen", MaxClientIDLen, contract.MaxClientIDLen},
		{"maxRequestIdLen", MaxRequestIDLen, contract.MaxRequestIDLen},
		{"maxSpawnCwdBytes", MaxSpawnCwdBytes, contract.MaxSpawnCwdBytes},
		{"maxSessionNameLen", MaxSessionNameLen, contract.MaxSessionNameLen},
		{"maxHostLen", MaxHostLen, contract.MaxHostLen},
		{"maxCwdLen", MaxCwdLen, contract.MaxCwdLen},
		{"maxBranchLen", MaxBranchLen, contract.MaxBranchLen},
		{"maxModelLen", MaxModelLen, contract.MaxModelLen},
		{"maxModelRefLen", MaxModelRefLen, contract.MaxModelRefLen},
		{"maxThinkingLevelLen", MaxThinkingLevelLen, contract.MaxThinkingLevelLen},
		{"maxExtensionVersionLen", MaxExtensionVersionLen, contract.MaxExtensionVersionLen},
		{"maxStateLen", MaxStateLen, contract.MaxStateLen},
		{"maxRunningToolLen", MaxRunningToolLen, contract.MaxRunningToolLen},
	}
	for _, check := range checks {
		if check.got != check.want {
			t.Errorf("%s = %d, contract %d", check.name, check.got, check.want)
		}
	}
}
