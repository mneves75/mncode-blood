CORE := ../../packages/client-runtime/blood
SOURCES := $(wildcard $(CORE)/src/*.blood) $(CORE)/package.blood
OUT := $(abspath target)
APP := $(OUT)/Replay.app
FIXTURE := ../../apps/server/scripts/dev-replay/bench_stream_transcript.ndjson
export BLOOD_JOBS ?= 3

.PHONY: all run verify ios wasm
all: $(APP)/Contents/MacOS/Replay

$(OUT):
	mkdir -p $@

$(OUT)/libreplay.a: $(SOURCES) | $(OUT)
	cd $(CORE) && blood build replay --offline --emit staticlib --emit-header $(OUT)/replay.h -o $@

$(APP)/Contents/MacOS/Replay: $(OUT)/libreplay.a Replay.swift Desktop.swift Info.plist $(FIXTURE) Makefile
	mkdir -p $(APP)/Contents/MacOS $(APP)/Contents/Resources
	cp Info.plist $(APP)/Contents/
	cp $(FIXTURE) $(APP)/Contents/Resources/stream.ndjson
	swiftc -O -parse-as-library -import-objc-header $(OUT)/replay.h Replay.swift Desktop.swift $< -o $@
	codesign --force --sign - $(APP)

run: all
	$(APP)/Contents/MacOS/Replay

verify: $(OUT)/verify wasm
	$(OUT)/verify $(FIXTURE)
	node verify.mjs $(OUT)/replay.wasm $(FIXTURE)

$(OUT)/verify: $(OUT)/libreplay.a Replay.swift Verify.swift
	swiftc -O -parse-as-library -import-objc-header $(OUT)/replay.h Replay.swift Verify.swift $< -o $@

wasm: $(OUT)/replay.wasm
$(OUT)/replay.wasm: $(SOURCES) | $(OUT)
	cd $(CORE) && blood build replay --offline --target wasm32-unknown-unknown --emit cdylib -o $@

ios: $(OUT)/verify-ios
$(OUT)/verify-ios: $(OUT)/libreplay-ios.a Replay.swift Verify.swift
	xcrun --sdk iphoneos swiftc -target arm64-apple-ios17.4 -parse-as-library -import-objc-header $(OUT)/replay-ios.h Replay.swift Verify.swift $< -o $@
$(OUT)/libreplay-ios.a: $(SOURCES) | $(OUT)
	cd $(CORE) && blood build replay --offline --target ios-arm64 --emit staticlib --emit-header $(OUT)/replay-ios.h -o $@
