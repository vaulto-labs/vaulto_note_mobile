#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(InkRecognizer, NSObject)

RCT_EXTERN_METHOD(inkLanguages:(NSArray<NSString *> *)tags
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(inkModelStatus:(NSString *)tag
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(downloadInkModel:(NSString *)tag
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(recognizeInk:(NSString *)tag
                  lines:(NSArray<NSDictionary *> *)lines
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
