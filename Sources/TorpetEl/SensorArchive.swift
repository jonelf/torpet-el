import Foundation

// The thermometers on disk, for other apps on this Mac (TorpetWeather) to read without asking the cloud.
// The format is described in README.md under "The thermometers on disk"; change both together.
//
//   ~/Library/Application Support/TorpetEl/sensors/
//     latest.json              the latest values of every thermometer, rewritten atomically on every refresh
//     <sensor id>/<yyyy-MM>.csv  every reading, one file per sensor and month (UTC), new lines appended at the end
//
// The archive is kept forever, while the cloud keeps 90 days: after a gap (the Mac asleep, the app not running) the
// next sync fetches what's missing, as long as it's still in the cloud.

actor SensorArchive {
    static let version = 1
    /// What the cloud keeps (KEEP_DAYS in cloud/lambda/index.mjs).
    static let cloudDays = 90

    static var dir: URL { CloudStore.dir.appendingPathComponent("sensors") }
    static var latestURL: URL { dir.appendingPathComponent("latest.json") }

    private let fm = FileManager.default
    /// Newest archived reading per sensor, so the files are read only once.
    private var newest: [String: Int] = [:]
    private var syncing = false

    private static let month: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy-MM"
        return f
    }()

    /// Fetches the readings each sensor is missing, then writes latest.json. A sensor that fails is tried again next time.
    func sync(_ sensors: [Sensor], fetchedAt: Date?, client: CloudClient) async {
        guard !syncing else { return }
        syncing = true
        defer { syncing = false }
        do {
            try fm.createDirectory(at: Self.dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        } catch {
            NSLog("SensorArchive: \(error.localizedDescription)")
            return
        }
        for s in sensors {
            do {
                try await append(s.id, client: client)
            } catch {
                NSLog("SensorArchive \(s.id): \(error.localizedDescription)")
            }
        }
        writeLatest(sensors, fetchedAt: fetchedAt)
    }

    // MARK: Readings

    private func append(_ id: String, client: CloudClient) async throws {
        let floor = Int(Date().timeIntervalSince1970) - Self.cloudDays * 86_400
        let last = try newest[id] ?? lastArchived(id) ?? (floor - 1)
        let since = max(last + 1, floor)
        let samples = try await client.sensorSamples(sensor: id, since: Date(timeIntervalSince1970: TimeInterval(since)))
            .filter { Int($0.date.timeIntervalSince1970) > last }
            .sorted { $0.date < $1.date }
        newest[id] = last
        guard !samples.isEmpty else { return }

        let dir = Self.dir.appendingPathComponent(id)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var byMonth: [(String, [SensorSample])] = []
        for s in samples {
            let m = Self.month.string(from: s.date)
            if byMonth.last?.0 == m { byMonth[byMonth.count - 1].1.append(s) } else { byMonth.append((m, [s])) }
        }
        for (m, rows) in byMonth {
            try appendLines(rows.map(Self.line).joined(), to: dir.appendingPathComponent("\(m).csv"))
        }
        newest[id] = Int(samples.last!.date.timeIntervalSince1970)
    }

    /// `t,temp,humidity,online`: Unix seconds, °C, %, 1 or 0. A value the sensor didn't report is left empty.
    private static func line(_ s: SensorSample) -> String {
        func num(_ v: Double?) -> String { v.map { String(format: "%g", $0) } ?? "" }
        return "\(Int(s.date.timeIntervalSince1970)),\(num(s.temp)),\(num(s.humidity)),\(s.online ? 1 : 0)\n"
    }

    private func appendLines(_ text: String, to url: URL) throws {
        guard fm.fileExists(atPath: url.path) else {
            try Data(("t,temp,humidity,online\n" + text).utf8).write(to: url, options: .atomic)
            return
        }
        let h = try FileHandle(forUpdating: url)
        defer { try? h.close() }
        let end = try h.seekToEnd()
        // A line cut off by a crash is ended, so the new lines start on their own; readers skip the broken one.
        var prefix = ""
        if end > 0 {
            try h.seek(toOffset: end - 1)
            if h.readData(ofLength: 1) != Data("\n".utf8) { prefix = "\n" }
            try h.seekToEnd()
        }
        try h.write(contentsOf: Data((prefix + text).utf8))
    }

    /// The time of the newest whole line in the sensor's newest month file, or nil if there is none.
    private func lastArchived(_ id: String) throws -> Int? {
        let dir = Self.dir.appendingPathComponent(id)
        guard let files = try? fm.contentsOfDirectory(atPath: dir.path) else { return nil }
        for name in files.filter({ $0.hasSuffix(".csv") }).sorted().reversed() {
            let text = try String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8)
            for line in text.split(separator: "\n").reversed() {
                let f = line.split(separator: ",", omittingEmptySubsequences: false)
                if f.count == 4, let t = Int(f[0]) { return t }
            }
        }
        return nil
    }

    // MARK: Latest values

    private struct Latest: Encodable {
        struct S: Encodable {
            let id: String
            let name: String
            let product: String?
            let online: Bool
            let temp: Double?
            let humidity: Double?
            let battery: String?
            let batteryPercent: Double?
            /// The newest reading in the archive, Unix seconds.
            let measuredAt: Int?
        }
        let version: Int
        /// When the cloud last fetched from Tuya, and when this file was written. Unix seconds.
        let fetchedAt: Int?
        let writtenAt: Int
        let sensors: [S]
    }

    private func writeLatest(_ sensors: [Sensor], fetchedAt: Date?) {
        let doc = Latest(
            version: Self.version,
            fetchedAt: fetchedAt.map { Int($0.timeIntervalSince1970) },
            writtenAt: Int(Date().timeIntervalSince1970),
            sensors: sensors.map {
                Latest.S(id: $0.id, name: $0.name, product: $0.product, online: $0.isOnline, temp: $0.temp,
                         humidity: $0.humidity, battery: $0.battery, batteryPercent: $0.batteryPercent,
                         measuredAt: newest[$0.id])
            })
        do {
            let enc = JSONEncoder()
            enc.outputFormatting = [.prettyPrinted, .sortedKeys]
            try enc.encode(doc).write(to: Self.latestURL, options: .atomic)
        } catch {
            NSLog("SensorArchive latest.json: \(error.localizedDescription)")
        }
    }
}
