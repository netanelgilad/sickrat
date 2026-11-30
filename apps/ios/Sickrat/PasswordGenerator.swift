import Foundation
import Security
import SwiftUI

struct PasswordConstraints: Sendable, Equatable {
  var length = 22
  var uppercase = true
  var lowercase = true
  var numbers = true
  var symbols = false
  var ambiguous = false
  var symbolCharacters = "!@#$%^&*()-_=+[]{}:,.?"
  var excludeCharacters = ""

  func groups() throws -> [[UInt8]] {
    guard (8...128).contains(length), (1...32).contains(symbolCharacters.utf8.count),
      Set(symbolCharacters.utf8).count == symbolCharacters.utf8.count,
      symbolCharacters.utf8.allSatisfy({ (33...126).contains($0) && !(48...57).contains($0) && !(65...90).contains($0) && !(97...122).contains($0) }),
      excludeCharacters.utf8.count <= 94, excludeCharacters.utf8.allSatisfy({ (32...126).contains($0) }) else {
      throw VaultError("Unsupported password rules. Use 8–128 characters and printable ASCII character lists.")
    }
    let excluded = Set((excludeCharacters + (ambiguous ? "" : "Il1O0")).utf8)
    let choices = [(uppercase, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"), (lowercase, "abcdefghijklmnopqrstuvwxyz"), (numbers, "0123456789"), (symbols, symbolCharacters)]
    let groups = choices.filter(\.0).map { Array($0.1.utf8).filter { !excluded.contains($0) } }
    guard !groups.isEmpty, groups.allSatisfy({ !$0.isEmpty }) else {
      throw VaultError("These password rules leave a required character type empty.")
    }
    return groups
  }
  func matches(_ value: String) throws -> Bool {
    let groups = try groups(), bytes = Array(value.utf8)
    let allowed = Set(groups.flatMap { $0 })
    return bytes.count == length && bytes.allSatisfy { allowed.contains($0) }
      && groups.allSatisfy { group in bytes.contains { group.contains($0) } }
  }
  func generate() throws -> String {
    let groups = try groups(), alphabet = groups.flatMap { $0 }
    // Reject bytes outside an exact multiple to avoid modulo bias. Reject whole
    // candidates missing a required class, so valid passwords are uniform.
    let ceiling = 256 - 256 % alphabet.count
    var entropy = [UInt8](repeating: 0, count: 1024), offset = 1024
    func next() throws -> UInt8 {
      if offset == entropy.count {
        guard SecRandomCopyBytes(kSecRandomDefault, entropy.count, &entropy) == errSecSuccess else { throw VaultError("Couldn’t generate a secure password. Try again.") }
        offset = 0
      }
      defer { offset += 1 }
      return entropy[offset]
    }
    for _ in 0..<10_000 {
      var bytes: [UInt8] = []
      while bytes.count < length {
        let byte = Int(try next())
        if byte < ceiling { bytes.append(alphabet[byte % alphabet.count]) }
      }
      if groups.allSatisfy({ group in bytes.contains { group.contains($0) } }) {
        return String(decoding: bytes, as: UTF8.self)
      }
    }
    throw VaultError("Couldn’t satisfy these password rules. Try again.")
  }
  var summary: String {
    let types = [(uppercase, "uppercase"), (lowercase, "lowercase"), (numbers, "digits"), (symbols, "symbols")].filter(\.0).map(\.1)
    return "\(length) characters · " + types.joined(separator: ", ")
      + (symbols ? "" : " · no symbols")
      + (ambiguous ? "" : " · excludes Il1O0")
      + (excludeCharacters.isEmpty ? "" : " · excludes \(excludeCharacters)")
      + (symbols ? " · allowed symbols: \(symbolCharacters)" : "")
  }
}

extension PasswordConstraints: Decodable {
  private struct Key: CodingKey {
    var stringValue: String
    var intValue: Int? { nil }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
  }
  init(from decoder: Decoder) throws {
    self.init()
    let c = try decoder.container(keyedBy: Key.self)
    let supported = Set(["length", "uppercase", "lowercase", "numbers", "symbols", "ambiguous", "symbolCharacters", "excludeCharacters"])
    guard c.allKeys.allSatisfy({ supported.contains($0.stringValue) }) else { throw VaultError("Update Sickrat to handle these password rules.") }
    func read<T: Decodable>(_ name: String, _ fallback: T) throws -> T {
      let key = Key(stringValue: name)!
      return c.contains(key) ? try c.decode(T.self, forKey: key) : fallback
    }
    length = try read("length", length)
    uppercase = try read("uppercase", uppercase); lowercase = try read("lowercase", lowercase)
    numbers = try read("numbers", numbers); symbols = try read("symbols", symbols)
    ambiguous = try read("ambiguous", ambiguous)
    symbolCharacters = try read("symbolCharacters", symbolCharacters)
    excludeCharacters = try read("excludeCharacters", excludeCharacters)
    _ = try groups()
  }
}

struct PasswordGeneratorView: View {
  @Environment(\.dismiss) private var dismiss
  @State private var policy = PasswordConstraints()
  let use: (String) -> Void
  @State private var error: String?
  private var validation: String? {
    do { _ = try policy.groups(); return nil } catch { return error.localizedDescription }
  }
  var body: some View {
    NavigationStack {
      Form {
        Section {
          Stepper("Length: \(policy.length)", value: $policy.length, in: 8...128)
          Toggle("Uppercase", isOn: $policy.uppercase)
          Toggle("Lowercase", isOn: $policy.lowercase)
          Toggle("Numbers", isOn: $policy.numbers)
          Toggle("Symbols", isOn: $policy.symbols)
          Toggle("Include ambiguous characters", isOn: $policy.ambiguous)
        } footer: { Text("Every selected character type appears at least once.") }
        Section("Character choices") {
          if policy.symbols {
            TextField("Allowed symbols", text: $policy.symbolCharacters).textInputAutocapitalization(.never).autocorrectionDisabled()
          }
          TextField("Exclude characters", text: $policy.excludeCharacters).textInputAutocapitalization(.never).autocorrectionDisabled()
        }
        if let explanation = validation ?? error { Section { Text(explanation).foregroundStyle(.red) } }
      }
      .navigationTitle("Password").navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Button("Use") {
            do { use(try policy.generate()); dismiss() } catch { self.error = error.localizedDescription }
          }.accessibilityLabel("Use password").disabled((try? policy.groups()) == nil)
        }
      }
    }
  }
}

struct RequestedSecretField: View {
  let ref: String
  let policy: PasswordConstraints?
  @Binding var value: String
  @State private var choosing = false
  @State private var error: String?
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(ref).font(.subheadline.weight(.medium)).textSelection(.enabled)
      if let policy { Text("Requested password: \(policy.summary)").font(.caption).foregroundStyle(.secondary) }
      SecureField("Value for \(ref)", text: $value).textInputAutocapitalization(.never).autocorrectionDisabled()
      Button(value.isEmpty ? "Generate password" : "Generate another password", systemImage: "sparkles") {
        if let policy {
          do { value = try policy.generate(); error = nil } catch { self.error = error.localizedDescription }
        } else { choosing = true }
      }.buttonStyle(.borderless).accessibilityLabel("Generate password for \(ref)")
      if let policy, !value.isEmpty {
        Label((try? policy.matches(value)) == true ? "Matches requested rules" : "Doesn’t meet requested rules",
              systemImage: (try? policy.matches(value)) == true ? "checkmark.circle" : "exclamationmark.circle")
          .font(.caption).foregroundStyle((try? policy.matches(value)) == true ? Color.secondary : .red)
      }
      if let error { Text(error).font(.caption).foregroundStyle(.red) }
    }.padding(.vertical, 5)
    .sheet(isPresented: $choosing) { PasswordGeneratorView { value = $0 } }
  }
}
