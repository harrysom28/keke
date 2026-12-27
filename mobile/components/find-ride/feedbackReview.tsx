import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  TouchableWithoutFeedback,
  View,
} from "react-native";
import React, { useContext, useState } from "react";

import { StarRating } from "@/components/StarRating";
import { AppContext } from "@/app/context";
import { CREATE_REVIEW } from "@/constants";
import { TRide } from "@/types";
import axios from "axios";
import { showMessage } from "react-native-flash-message";
import tw from "@/lib/tailwind";
import { useCombinedSafeInsets, sheetFooterBottomPadding } from "@/hooks/useCombinedSafeInsets";
import { useDispatch } from "react-redux";

interface Props {
  // bottomSheetRef: React.RefObject<BottomSheetMethods>;
  temp: TRide;
  action: () => void;
}

let Ratings: Array<string> = ["Bad", "Poor", "OK", "Great", "Excellent"];

const ReviewSheet = ({ temp, action }: Props) => {
  const { apiConfig } = useContext(AppContext);
  const dispatch = useDispatch();
  const insets = useCombinedSafeInsets();
  const [rating, setRating] = useState(5);
  const [review, setReview] = useState("");
  const [loading, setLoading] = useState<boolean>(false);

  const CreateReview = () => {
    setLoading(true);
    const data = {
      rideId: temp?.ride_id ?? (temp as { _id?: string })?._id,
      rating,
      review: review.length > 0 ? review : Ratings[rating - 1],
    };
    axios
      .post(CREATE_REVIEW, data, apiConfig)
      .then(({ data }) => {
        showMessage({ type: "success", message: data?.message });
        action();
      })
      .catch((err) => {
        console.log(err?.response?.data);
        if (err?.response?.data?.message) {
          showMessage({
            type: "danger",
            message: err?.response?.data.message,
          });
        }
        if (err?.response?.data?.error) {
          const errorMessage = typeof err?.response?.data?.error === 'string' 
            ? err.response.data.error 
            : (err.response.data.error?.message || err.response.data.message || 'An error occurred');
          showMessage({
            type: "danger",
            message: errorMessage,
          });
        }
      })
      .finally(() => setLoading(false));
  };

  return (
    <>
      <TouchableWithoutFeedback onPress={Keyboard.dismiss}>
        <View style={tw`flex-1`}>
          <ScrollView
            style={tw`flex-1`}
            keyboardShouldPersistTaps="always"
            keyboardDismissMode="on-drag"
            automaticallyAdjustKeyboardInsets
            showsVerticalScrollIndicator={false}
            contentContainerStyle={tw`pb-4`}
          >
            <StarRating value={rating} onChange={setRating} style={tw`mt-3 mb-5`} />
            <Text
              style={tw.style(`text-center text-xl text-[#2A2A2A]`, {
                fontFamily: "RobotoBold",
              })}
            >
              {Ratings[rating - 1]}
            </Text>
            <Text
              style={tw.style(`text-center text-base text-[#8E8E93]`, {
                fontFamily: "RobotoMedium",
              })}
            >
              How was your trip with{" "}
              {temp?.driver?.driver_name ?? (temp?.driver as { name?: string } | undefined)?.name ?? "your driver"}?
            </Text>

            <TextInput
                value={review}
                onChangeText={(text) => setReview(text)}
                style={tw.style(
                  `h-[118px] text-base my-5 p-3 text-black border border-[#B8B8B8] rounded-[8px]`,
                  {
                    fontFamily: "RobotoRegular",
                    verticalAlign: "top",
                  }
                )}
                placeholder="Write your text"
                placeholderTextColor="#D0D0D0"
                multiline
              />
          </ScrollView>

          <View
            style={[
              tw`bg-white border-t border-[#F0F0F0] pt-3 px-0`,
              { paddingBottom: sheetFooterBottomPadding(insets.bottom) },
            ]}
            collapsable={false}
          >
            <Pressable
              onPress={CreateReview}
              style={tw`bg-base-green py-4 rounded min-h-[48px] justify-center`}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              {loading ? (
                <ActivityIndicator color="white" />
              ) : (
                <Text
                  style={tw.style(`text-base text-center text-white`, {
                    fontFamily: "RobotoMedium",
                  })}
                >
                  Submit
                </Text>
              )}
            </Pressable>
          </View>
        </View>
      </TouchableWithoutFeedback>
    </>
  );
};

export default ReviewSheet;
