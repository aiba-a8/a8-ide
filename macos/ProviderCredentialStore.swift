import Foundation
import Darwin

struct ProviderCredentialStore {
    static let local = Self(directory: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("A8 IDE/Provider Credentials", isDirectory: true))

    let directory: URL

    func contains(_ id: String) -> Bool {
        (try? existingFile(id)) != nil
    }

    func read(_ id: String) throws -> String? {
        guard let file = try existingFile(id) else { return nil }
        let data = try Data(contentsOf: file)
        guard let key = String(data: data, encoding: .utf8), !key.isEmpty,
              !key.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else {
            throw ModelSettings.Failure(message: "本地 API Key 文件格式无效，请重新保存")
        }
        return key
    }

    func withUpdate(id: String, key: String?, save: () throws -> Void) throws {
        let previous = try existingFile(id).map { try Data(contentsOf: $0) }
        if let key {
            try store(Data(key.utf8), id: id)
        } else {
            try remove(id)
        }
        do {
            try save()
        } catch {
            if let previous { try store(previous, id: id) }
            else { try remove(id) }
            throw error
        }
    }

    private func store(_ data: Data, id: String) throws {
        let file = try fileURL(id)
        let manager = FileManager.default
        try manager.createDirectory(at: directory, withIntermediateDirectories: true,
                                    attributes: [.posixPermissions: 0o700])
        try verifyDirectory()
        try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        let scratch = directory.appendingPathComponent("." + UUID().uuidString)
        let fd = Darwin.open(scratch.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw posixError() }
        defer { try? manager.removeItem(at: scratch) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        guard Darwin.fchmod(fd, S_IRUSR | S_IWUSR) == 0 else { throw posixError() }
        try handle.write(contentsOf: data)
        try handle.close()
        guard Darwin.rename(scratch.path, file.path) == 0 else { throw posixError() }
    }

    private func remove(_ id: String) throws {
        guard let file = try existingFile(id) else { return }
        try FileManager.default.removeItem(at: file)
    }

    private func fileURL(_ id: String) throws -> URL {
        guard let identifier = UUID(uuidString: id) else {
            throw ModelSettings.Failure(message: "供应商标识无效")
        }
        return directory.appendingPathComponent(identifier.uuidString + ".key")
    }

    private func existingFile(_ id: String) throws -> URL? {
        let file = try fileURL(id)
        guard FileManager.default.fileExists(atPath: file.path) else { return nil }
        try verifyDirectory()
        let values = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else {
            throw ModelSettings.Failure(message: "本地 API Key 文件路径无效")
        }
        return file
    }

    private func verifyDirectory() throws {
        let values = try directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard values.isDirectory == true, values.isSymbolicLink != true else {
            throw ModelSettings.Failure(message: "本地 API Key 目录无效")
        }
    }

    private func posixError() -> NSError {
        NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
}
