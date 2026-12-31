#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(VaultoAudioFileCrypto, NSObject)

RCT_EXTERN_METHOD(encryptFile:(NSString *)src
                  dst:(NSString *)dst
                  keyHex:(NSString *)keyHex
                  prefix:(NSString *)prefix
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(decryptFile:(NSString *)src
                  dst:(NSString *)dst
                  keyHex:(NSString *)keyHex
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(toUpload:(NSString *)src
                  dst:(NSString *)dst
                  localKeyHex:(NSString *)localKeyHex
                  masterKeyHex:(NSString *)masterKeyHex
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(fromDownload:(NSString *)src
                  dst:(NSString *)dst
                  masterKeyHex:(NSString *)masterKeyHex
                  localKeyHex:(NSString *)localKeyHex
                  prefix:(NSString *)prefix
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(reencryptFile:(NSString *)src
                  dst:(NSString *)dst
                  oldKeyHex:(NSString *)oldKeyHex
                  newKeyHex:(NSString *)newKeyHex
                  prefix:(NSString *)prefix
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
