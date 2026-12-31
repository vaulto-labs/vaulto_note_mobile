#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(AudioConcat, NSObject)

RCT_EXTERN_METHOD(concatM4a:(NSArray<NSString *> *)inputUris
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
