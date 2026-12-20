#!/bin/bash
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src="$here/../../mobile/ios/App/App"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
{
    echo 'import AVFoundation
import ImageIO'
    sed -e 's/private let session: URLSession/private let session: FixtureSession/' \
        -e 's/^        session = PhotosTransport.makeSession()/        session = store.fixture/' "$src/BackupClient.swift"
    sed -n '/^enum VaultPhoto/,$p' "$src/BackupEngine.swift"
    cat "$here/ios-confirm.swift"
} > Fixture.swift
swiftc -parse-as-library -module-cache-path "$scratch/modules" Fixture.swift -o fixture
./fixture "$here/../../mobile/android/app/src/androidTest/resources/phe2-previews.json"
