import CryptoKit
import Foundation
import XCTest
@testable import Sickrat

final class PasswordGeneratorTests: XCTestCase {
  func testSharedPoliciesAndGeneratedValues() throws {
    let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "password-constraints", withExtension: "json"))
    let fixtures = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [[String: Any]])
    for fixture in fixtures {
      let encoded = try JSONSerialization.data(withJSONObject: fixture["policy"]!)
      if fixture["valid"] as? Bool != true {
        XCTAssertThrowsError(try JSONDecoder().decode(PasswordConstraints.self, from: encoded), fixture["name"] as? String ?? "")
        continue
      }
      let policy = try JSONDecoder().decode(PasswordConstraints.self, from: encoded)
      for sample in fixture["values"] as? [[String: Any]] ?? [] {
        XCTAssertEqual(try policy.matches(sample["value"] as! String), sample["matches"] as? Bool, fixture["name"] as? String ?? "")
      }
      var generated = Set<String>()
      for _ in 0..<25 {
        let value = try policy.generate()
        XCTAssertTrue(try policy.matches(value))
        generated.insert(value)
      }
      XCTAssertGreaterThan(generated.count, 1)
    }
  }
  func testApprovalResourcePreservesGenerationRules() throws {
    let data = Data(#"{"type":"secret","ref":"service/password/next","generate":{"length":18,"symbols":false}}"#.utf8)
    let resource = try JSONDecoder().decode(Approval.Resource.self, from: data)
    XCTAssertEqual(resource.generate?.length, 18)
    XCTAssertEqual(resource.generate?.symbols, false)
  }
}

private final class PasswordApprovalNetwork: URLProtocol, @unchecked Sendable {
  static var record: [String: Any] { ["id":"test", "device":"Test agent", "command":"test", "secretRefs":["service/password/next"], "resourceRequests":[["type":"secret","ref":"service/password/next","generate":["length":18,"symbols":false]]], "status":"pending", "expired":false, "expiresAt":"2099-01-01T00:00:00Z", "ephemeralPublicKey":["kty":"EC","crv":"P-256","x":"test","y":"test"]] }
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    guard request.httpMethod == "GET", request.url?.path == "/api/approvals/test" else {
      client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse)); return
    }
    client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject:["approval":Self.record]))
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}

@MainActor final class PasswordApprovalTests: XCTestCase {
  func testApprovalRevalidatesFreshRulesBeforeEncryptingOrPosting() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [PasswordApprovalNetwork.self]
    let model = VaultModel(session: URLSession(configuration: configuration))
    model.endpoint = "https://test.example"
    model.key = SymmetricKey(data: Data(repeating: 42, count: 32))
    let request = try JSONDecoder().decode(Approval.self, from: JSONSerialization.data(withJSONObject: PasswordApprovalNetwork.record))
    do {
      try await model.approve(request, missingValues:["service/password/next":"not valid"])
      XCTFail("A typed value that breaks the requested rules must not be granted.")
    } catch { XCTAssertTrue(error.localizedDescription.contains("requested password rules")) }
    model.secrets = [Secret(id:"existing",ref:"service/password/next",label:"Existing",updatedAt:"")]
    do {
      try await model.approve(request, missingValues:[:])
      XCTFail("An existing secret must not be used by a generated-password request.")
    } catch { XCTAssertTrue(error.localizedDescription.contains("already exists")) }
  }
}
